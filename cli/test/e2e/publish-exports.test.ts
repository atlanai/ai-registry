import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { parse } from "yaml";
import { registry } from "#test/kit/builders/registry.ts";
import { type Aireg, fileTest as test } from "#test/kit/fixtures.ts";
import { lockPath, manifestPath, writeManifestIn } from "#test/kit/scope.ts";
import { skillBody } from "#test/kit/spec-root.ts";

let aireg: Aireg;
/** The repository that makes the skill and the agent, with its registry folder inside it. */
let maker: string;
/** Another project, which installs from that registry folder. */
let project: string;

const EXPORTS = `exports:
  - .claude/skills
  - path: .claude/agents/reviewer.md
    depends_on:
      - ./.claude/skills/review
`;

const envelope = async (kind: string, name: string, version: string) =>
  JSON.parse(
    await readFile(
      join(maker, "registry", "artifacts", "eng", kind, name, version, "artifact.json"),
      "utf8",
    ),
  );

const publish = (...args: string[]) => aireg(["publish", ...args], { cwd: maker });

test.beforeAll(async ({ aireg: run, tmp, project: dir, git }) => {
  [aireg, maker, project] = [run, join(tmp, "maker"), dir];
  await git.init(maker);
  for (const name of ["review", "scratch"]) {
    await mkdir(join(maker, ".claude", "skills", name), { recursive: true });
    await writeFile(
      join(maker, ".claude", "skills", name, "SKILL.md"),
      skillBody(name, `The ${name} checklist.`),
    );
  }
  await mkdir(join(maker, ".claude", "agents"), { recursive: true });
  await writeFile(
    join(maker, ".claude", "agents", "reviewer.md"),
    "---\nname: reviewer\ndescription: Reviews a pull request.\n---\nReview it.\n",
  );
  // A README beside the skills is no agent, so the glob skips it.
  await writeFile(join(maker, ".claude", "skills", "README.md"), "# Our skills\n");
  await writeManifestIn(maker, `${EXPORTS}publish:\n  to: ./registry/eng\n`);
  // The scratch skill is never committed, so the glob leaves it out.
  await git(maker, "add", ".claude/skills/review", ".claude/skills/README.md", ".claude/agents");
  await git(maker, "add", ".registry");
  await git(maker, "commit", "-qm", "exports");
  // Nor is a note written in the review skill since, so its folder is published without it.
  await writeFile(join(maker, ".claude", "skills", "review", "draft.md"), "Not yet.\n");
  const made = await aireg(["registry", "init", "registry", "--name", "maker", "-y"], {
    cwd: maker,
  });
  expect(made.code, made.stderr).toBe(0);
});

describe("publishing a repository's exports", () => {
  test("plans each tracked export, after what it depends on, under --dry-run", async () => {
    const shown = await publish("--dry-run");
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toMatch(
      /add {5}eng\/skill\/review {2}0\.1\.0\n {2}add {5}eng\/agent\/reviewer {2}0\.1\.0, depends on review 0\.1\.0/,
    );
    expect(shown.stdout).not.toContain("scratch");
    expect(shown.stdout).toContain(
      "Skipped .claude/skills/README.md, which has no name and description in its front matter, so it is no agent.",
    );

    const json = await publish("--dry-run", "--json");
    expect(json.code, json.stderr).toBe(0);
    expect(JSON.parse(json.stdout).data).toEqual({
      dryRun: true,
      target: { registry: "./registry", namespace: "eng" },
      artifacts: [
        expect.objectContaining({ name: "review", version: "0.1.0", dependsOn: [] }),
        expect.objectContaining({
          name: "reviewer",
          kind: "agent",
          registry: "./registry",
          namespace: "eng",
          version: "0.1.0",
          published: false,
          dependsOn: [{ to: "eng/skill/review@0.1.0" }],
        }),
      ],
      skipped: [],
    });
  });

  test("publishes them with the edge, and nothing again when nothing changed", async () => {
    const sent = await publish("-y");
    expect(sent.code, sent.stderr).toBe(0);
    expect((await envelope("agent", "reviewer", "0.1.0")).relationships).toEqual([
      { rel_type: "depends_on", to: "eng/skill/review@0.1.0" },
    ]);
    const files = (await envelope("skill", "review", "0.1.0")).files as { path: string }[];
    expect(files.map((file) => file.path)).toEqual(["SKILL.md"]);
    const valid = await aireg(["registry", "validate"], { cwd: join(maker, "registry") });
    expect(valid.code, valid.stdout + valid.stderr).toBe(0);
    expect((await publish("-y")).stdout).toMatch(/Nothing new to publish/);
  });

  test("installs the agent elsewhere with the skill it depends on", async () => {
    await mkdir(join(project, ".claude"), { recursive: true });
    expect((await aireg(["init", "-y"])).code).toBe(0);
    const declared = await aireg(["registry", "add", join(maker, "registry"), "--as", "maker"]);
    expect(declared.code, declared.stderr).toBe(0);
    const added = await aireg(["add", "maker/eng/agent/reviewer@0.1.0", "-y"]);
    expect(added.code, added.stderr).toBe(0);
    expect(
      await readFile(join(project, ".claude", "skills", "review", "SKILL.md"), "utf8"),
    ).toContain("The review checklist.");
    const rows = (
      parse(await readFile(lockPath(project), "utf8")) as {
        artifacts: Record<string, { version?: string; needed_by?: string[]; depends_on?: object }>;
      }
    ).artifacts;
    expect(rows.reviewer).toMatchObject({ version: "0.1.0" });
    expect(rows.review).toMatchObject({ version: "0.1.0", needed_by: ["reviewer"] });
  });
});

describe("removing an artifact an export depends on", () => {
  let repo: string;
  const run = (...args: string[]) => aireg(args, { cwd: repo });
  const manifest = () => readFile(manifestPath(repo), "utf8");
  const DEPENDS = "    depends_on:\n      - acme/acme/skill/lint\n";

  test.beforeAll(async ({ tmp }) => {
    repo = join(tmp, "depending");
    const market = await registry(join(tmp, "lint-market"), { name: "acme", slug: "acme" })
      .skill("acme/lint@1.0.0")
      .write();
    await mkdir(join(repo, ".claude", "agents"), { recursive: true });
    await writeFile(
      join(repo, ".claude", "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Reviews a pull request.\n---\nReview it.\n",
    );
    expect((await run("init", "-y")).code).toBe(0);
    expect((await run("registry", "add", market, "--as", "acme")).code).toBe(0);
    const added = await run("add", "acme/acme/skill/lint", "-y");
    expect(added.code, added.stderr).toBe(0);
    await appendFile(
      manifestPath(repo),
      `exports:\n  - path: .claude/agents/reviewer.md\n${DEPENDS}`,
    );
  });

  test("is refused before anything is written, naming the export", async () => {
    const before = await manifest();
    for (const args of [["lint"], ["--all"]]) {
      const removed = await run("remove", ...args, "-y");
      expect(removed.code).toBe(1);
      expect(removed.stderr).toContain(
        'depends on "acme/acme/skill/lint", which is not listed under `artifacts:`.',
      );
    }
    expect(await manifest()).toBe(before);
    expect((await run("list")).stdout).toMatch(/ lint\s+skill/);
  });
});
