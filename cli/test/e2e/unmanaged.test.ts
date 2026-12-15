import { realpathSync } from "node:fs";
import { chmod, mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { describe, expect } from "vitest";
import { skillFile, skillsFolder } from "#test/kit/builders/layouts.ts";
import { test as base } from "#test/kit/fixtures.ts";

const ACME = join(import.meta.dirname, "..", "..", "..", "examples", "acme-registry");

/** A home whose Claude folder holds a skill and an agent nothing installed. */
const test = base.extend("status", async ({ aireg, home }) => {
  const claude = join(home.dir, ".claude");
  await mkdir(join(claude, "skills", "notes"), { recursive: true });
  await writeFile(
    join(claude, "skills", "notes", "SKILL.md"),
    "---\nname: notes\ndescription: Keep notes.\n---\n",
  );
  await mkdir(join(claude, "agents"), { recursive: true });
  await writeFile(join(claude, "agents", "triage.md"), "---\nname: triage\n---\n");
  return async (args: string[]) => {
    const ran = await aireg(["status", "-g", ...args], { cwd: home.dir });
    expect(ran.code, ran.stderr).toBe(0);
    return ran.stdout;
  };
});

describe("aireg status, for what nothing manages", () => {
  test("names each unmanaged artifact, of every kind, and where it is", async ({ status }) => {
    const out = await status([]);
    expect(out).toContain("2 unmanaged");
    expect(out).toMatch(/notes\s+skill\s+Claude Code\s+~\/\.claude\/skills\/notes/);
    expect(out).toMatch(/triage\s+agent\s+Claude Code\s+~\/\.claude\/agents\/triage\.md/);
  });

  test("reads Codex's own agent files, and names a link whose target is gone", async ({
    status,
    home,
  }) => {
    const agents = join(home.dir, ".codex", "agents");
    await mkdir(agents, { recursive: true });
    const toml = (name: string) =>
      `name = "${name}"\ndescription = "Written by hand."\ndeveloper_instructions = "Hi."\n`;
    await writeFile(join(agents, "triage.toml"), toml("triage"));
    await writeFile(join(agents, "solo.toml"), toml("solo"));
    const gone = join(home.dir, ".claude", "agents", "gone.md");
    await symlink(join(home.dir, "nowhere.md"), gone);

    const { data } = JSON.parse(await status(["--json"]));
    const targetsOf = (name: string) =>
      data.unmanaged.find((item: { name: string }) => item.name === name)?.targets;
    expect(targetsOf("triage")).toEqual(["claude-code", "codex"]);
    expect(targetsOf("solo")).toEqual(["codex"]);
    const triage = data.unmanaged.find((item: { name: string }) => item.name === "triage");
    expect(triage.harnesses).toEqual(["claude", "codex"]);
    // As aireg 0.1 printed it: `target` is where the link points.
    expect(data.dangling).toEqual([
      { path: gone, target: join(home.dir, "nowhere.md"), harness: "claude" },
    ]);

    const text = await status([]);
    expect(text).toContain("1 dangling link");
    expect(text).toMatch(/~\/\.claude\/agents\/gone\.md\s+Claude Code\s+\S*nowhere\.md/);
  });
});

const PDF = { description: "Extract text from PDF files.", body: "Use pdftotext, then camelot.\n" };
const SQL = { description: "Find mistakes in SQL.", body: "Check every DELETE has a WHERE.\n" };
const REVIEW = { description: "Review a pull request.", body: "Read the diff, then the tests.\n" };
const TESTS = { description: "Write unit tests.", body: "One test per behavior.\n" };
const CSV = { description: "Clean a CSV file.", body: "Trim cells, then drop duplicate rows.\n" };
const CHECK = { description: "Check a deploy is safe.", body: "Run scripts/check.sh first.\n" };

interface Group {
  match: string;
  artifacts: { name: string; path: string; registry?: string }[];
}

const FILL = { description: "Fill PDF forms.", body: "Use pdftk.\n" };
const EXTRACT = { description: "Extract text from PDF files.", body: "Use pdftotext.\n" };

describe("aireg status, for skills that are copies or share a name", () => {
  test("names each group once, and nothing that is only alike or a link", async ({
    aireg,
    home,
    tmp,
  }) => {
    const acme = await skillsFolder(join(tmp, "acme"))
      .skill("skills/pr-review", REVIEW)
      .skill("skills/sql-lint", SQL)
      .skill("skills/docker-debug", { description: "Debug a container.", body: "Read the logs.\n" })
      .write();
    const team = await skillsFolder(join(tmp, "team"))
      .skill("skills/code-review", REVIEW)
      .skill("skills/docker-deploy", {
        description: "Roll out an image.",
        body: "Push, then roll.\n",
      })
      .write();
    for (const registry of [acme, team]) {
      const added = await aireg(["add", registry, "--all", "-g", "-y"], { cwd: home.dir });
      expect(added.code, added.stderr).toBe(0);
    }
    await skillsFolder(home.dir)
      .skill(".claude/skills/pdf-tools", PDF)
      .skill(".claude/skills/pdf-helper", PDF)
      .skill(".claude/skills/sql-linter", SQL)
      .skill(".claude/skills/test-writer", TESTS)
      .skill(".claude/skills/csv-clean", CSV)
      .skill(".claude/skills/git-bisect", { description: "Find a bad commit.", body: "Bisect.\n" })
      .skill(".claude/skills/deploy-check", CHECK)
      .file(".claude/skills/deploy-check/scripts/check.sh", "#!/bin/sh\n")
      .skill(".agents/skills/pdf-tools", { description: "Fill PDF forms.", body: "Use pdftk.\n" })
      .skill(".agents/skills/test-writer", TESTS)
      .skill(".agents/skills/test-runner", { description: "Run the tests.", body: "Run them.\n" })
      .skill(".agents/skills/deploy-check-v2", CHECK)
      .file(
        ".agents/skills/csv-tidy/SKILL.md",
        skillFile("csv-tidy", CSV.description, CSV.body).replaceAll("\n", "\r\n"),
      )
      .write();
    await mkdir(join(home.dir, ".agents", "skills"), { recursive: true });
    await symlink(
      join(home.dir, ".claude", "skills", "git-bisect"),
      join(home.dir, ".agents", "skills", "git-bisect"),
    );

    const ran = await aireg(["status", "-g", "--json"], { cwd: home.dir });
    expect(ran.code, ran.stderr).toBe(0);
    // Real paths, so a temporary folder behind a link, as on macOS, still reads under the home.
    const real = realpathSync(home.dir);
    const where = (copy: Group["artifacts"][number]) =>
      copy.registry ?? relative(real, copy.path).split(sep).join("/");
    const groups = (JSON.parse(ran.stdout).data.duplicates as Group[]).map((group) => [
      group.match,
      ...group.artifacts.map((copy) => `${copy.name} ${where(copy)}`),
    ]);
    expect(groups).toEqual([
      ["identical", "code-review team", "pr-review acme"],
      ["identical", "csv-clean .claude/skills/csv-clean", "csv-tidy .agents/skills/csv-tidy"],
      ["identical", "pdf-helper .claude/skills/pdf-helper", "pdf-tools .claude/skills/pdf-tools"],
      ["identical", "sql-lint acme", "sql-linter .claude/skills/sql-linter"],
      [
        "identical",
        "test-writer .agents/skills/test-writer",
        "test-writer .claude/skills/test-writer",
      ],
      ["name", "pdf-tools .agents/skills/pdf-tools", "pdf-tools .claude/skills/pdf-tools"],
    ]);

    const text = await aireg(["status", "-g"], { cwd: home.dir });
    expect(text.stdout).toMatch(/pdf-tools +skill +\.agents +~\/\.agents\/skills\/pdf-tools/);
    expect(text.stderr).toContain(
      "code-review (installed from team) and pr-review (installed from acme) have the same files.",
    );
    expect(text.stderr).toMatch(/2 different pdf-tools skills: ~\/\.agents\/skills\/pdf-tools, /);
  });
});

describe("unmanaged skills of one name whose files differ", () => {
  test("sync and publish name both copies and take neither", async ({ aireg, home, tmp }) => {
    const registryRoot = join(tmp, "registry");
    const made = await aireg(["registry", "init", registryRoot, "--name", "team", "-y"], {
      cwd: home.dir,
    });
    expect(made.code, made.stderr).toBe(0);
    const added = await aireg(["registry", "add", registryRoot, "-g", "-y"], { cwd: home.dir });
    expect(added.code, added.stderr).toBe(0);
    await skillsFolder(home.dir)
      .skill(".claude/skills/pdf", EXTRACT)
      .skill(".agents/skills/pdf", FILL)
      .skill(".claude/skills/csv", { description: "Clean a CSV file.", body: "Trim cells.\n" })
      .write();

    const preview = await aireg(["sync", "-g", "--dry-run", "--json"], { cwd: home.dir });
    const data = JSON.parse(preview.stdout).data;
    expect(data.local.map((item: { name: string }) => item.name)).toEqual(["csv"]);
    expect(
      data.differing.map((item: { name: string; path: string }) => `${item.name} ${item.path}`),
    ).toEqual(["pdf .claude/skills/pdf", "pdf .agents/skills/pdf"]);

    const sent = await aireg(["publish", "-g", "--to", "team/platform", "--yes"], {
      cwd: home.dir,
    });
    expect(sent.code, sent.stderr).toBe(0);
    expect(sent.stderr).toContain("2 different pdf skills, so none was taken");
    expect(sent.stderr).toContain(".agents/skills/pdf");
    expect(sent.stderr).toContain(".claude/skills/pdf");
    expect(await readdir(join(registryRoot, "artifacts", "platform", "skill"))).toEqual(["csv"]);
  });
});

describe("aireg status, past what it cannot read", () => {
  // Root reads any folder, and Windows has no mode bits to take away.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports status past a folder beside the skills it may not read",
    async ({ aireg, project }) => {
      await mkdir(join(project, ".registry"), { recursive: true });
      await writeFile(
        join(project, ".registry", "manifest.yml"),
        `registries:\n  acme: ${ACME}\nartifacts:\n  - acme/engineering/skill/pr-review\n`,
      );
      expect((await aireg(["install", "--for", "claude-code"])).code).toBe(0);
      const locked = join(project, ".claude", "skills", "locked");
      await mkdir(locked);
      await chmod(locked, 0o000);
      try {
        const status = await aireg(["status", "--json"]);
        expect(status.code, status.stderr).toBe(0);
        expect(status.json().ok).toBe(true);
      } finally {
        await chmod(locked, 0o700);
      }
    },
  );
});
