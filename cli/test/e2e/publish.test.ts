import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { fileTest as test } from "#test/kit/fixtures.ts";
import { skillBody } from "#test/kit/spec-root.ts";

let registryRoot: string;
/** Where the artifacts being published are written, outside any target folder. */
let work: string;

const versions = async (namespace: string, kind: string, name: string) =>
  readFile(join(registryRoot, "artifacts", namespace, kind, name, "versions.json"), "utf8");

test.beforeAll(async ({ tmp }) => {
  registryRoot = join(tmp, "registry");
  work = join(tmp, "work");
  await Promise.all([
    mkdir(join(work, "skills", "lint"), { recursive: true }),
    mkdir(join(work, "skills", "deploy"), { recursive: true }),
  ]);
  await writeFile(
    join(work, "skills", "lint", "SKILL.md"),
    skillBody("lint", "lint", "Run the linter.\n"),
  );
  await writeFile(
    join(work, "skills", "deploy", "SKILL.md"),
    skillBody("deploy", "deploy", "Tag and publish.\n"),
  );
});

describe("creating a registry and publishing into it", () => {
  test("creates an empty registry, and declares it only when added", async ({ aireg }) => {
    const made = await aireg(["registry", "init", registryRoot, "--name", "team", "-y"], {
      cwd: work,
    });
    expect(made.code, made.stderr).toBe(0);
    expect(JSON.parse(await readFile(join(registryRoot, "index.json"), "utf8")).entries).toEqual(
      [],
    );
    const again = await aireg(["registry", "init", registryRoot, "-y"], { cwd: work });
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain("Nothing was changed");
    expect((await aireg(["registry", "add", registryRoot], { cwd: work })).code).toBe(0);
  });

  test("publishes what a glob matches, each at 0.1.0", async ({ aireg }) => {
    const sent = await aireg(["publish", "skills/*", "--to", "team/platform", "--yes"], {
      cwd: work,
    });
    expect(sent.code, sent.stderr).toBe(0);
    expect(sent.stdout).toMatch(/add\s+platform\/skill\/deploy\s+0\.1\.0/);
    expect(sent.stdout).toMatch(/add\s+platform\/skill\/lint\s+0\.1\.0/);
  });

  test("bumps a patch by default, and as asked otherwise", async ({ aireg }) => {
    await appendFile(join(work, "skills", "lint", "SKILL.md"), "Also typecheck.\n");
    expect(
      (await aireg(["publish", "skills/lint", "--to", "team/platform", "--yes"], { cwd: work }))
        .code,
    ).toBe(0);
    await appendFile(join(work, "skills", "lint", "SKILL.md"), "And format.\n");
    const minor = ["publish", "skills/lint", "--to", "team/platform", "--bump", "minor", "--yes"];
    expect((await aireg(minor, { cwd: work })).code).toBe(0);
    expect(await versions("platform", "skill", "lint")).toMatch(/0\.2\.0[\s\S]*0\.1\.1/);
  });

  test("takes an exact version, and never rewrites one that is published", async ({ aireg }) => {
    await appendFile(join(work, "skills", "lint", "SKILL.md"), "Strictly.\n");
    const exact = ["publish", "skills/lint", "--to", "team/platform/skill/lint@1.0.0", "--yes"];
    expect((await aireg(exact, { cwd: work })).code).toBe(0);
    const taken = await aireg(exact, { cwd: work });
    expect(taken.code).not.toBe(0);
    expect(taken.stderr).toMatch(/already published/);
  });

  test("writes each of three publishes at once at the version it reports, or refuses it", async ({
    aireg,
  }) => {
    const racers = ["a", "b", "c"];
    for (const racer of racers) {
      await mkdir(join(work, "race", racer, "racer"), { recursive: true });
      await writeFile(
        join(work, "race", racer, "racer", "SKILL.md"),
        skillBody("racer", "racer", `Run ${racer}.\n`),
      );
    }
    const sent = await Promise.all(
      racers.map((racer) =>
        aireg(["publish", `race/${racer}/racer`, "--to", "team/platform", "--yes"], { cwd: work }),
      ),
    );

    const reported: string[] = [];
    const refused: string[] = [];
    for (const [at, run] of sent.entries()) {
      if (run.code !== 0) {
        refused.push(run.stderr);
        continue;
      }
      const version = /racer {2}(?:[\d.]+ → )?([\d.]+)/.exec(run.stdout)?.[1] ?? "";
      reported.push(version);
      expect(
        await readFile(
          join(registryRoot, "artifacts", "platform", "skill", "racer", version, "SKILL.md"),
          "utf8",
        ),
      ).toContain(`Run ${racers[at]}.`);
    }
    for (const stderr of refused) {
      expect(stderr).toMatch(
        /platform\/skill\/racer@[\d.]+ is already published with other content\./,
      );
    }
    expect(reported.length).toBeGreaterThan(0);
    const listed = JSON.parse(await versions("platform", "skill", "racer")).versions.map(
      (row: { version: string }) => row.version,
    );
    expect([...listed].sort()).toEqual([...reported].sort());
    expect((await aireg(["registry", "validate"], { cwd: registryRoot })).code).toBe(0);
  });

  test("publishes an agent named by its AGENT.md, without the files beside it", async ({
    aireg,
  }) => {
    const agent = join(work, "reviewer");
    await mkdir(agent, { recursive: true });
    const body = "---\nname: reviewer\ndescription: Reviews code.\n---\nReview it.\n";
    await writeFile(join(agent, "AGENT.md"), body);
    await writeFile(join(agent, "companion.txt"), "Keep this local.\n");
    const sent = await aireg(["publish", "reviewer/AGENT.md", "--to", "team/data", "--yes"], {
      cwd: work,
    });
    expect(sent.code, sent.stderr).toBe(0);
    const stored = join(registryRoot, "artifacts", "data", "agent", "reviewer", "0.1.0");
    const envelope = JSON.parse(await readFile(join(stored, "artifact.json"), "utf8"));
    expect(envelope.files.map(({ path }: { path: string }) => path)).toEqual(["AGENT.md"]);
    expect(await readFile(join(stored, "AGENT.md"), "utf8")).toBe(body);
  });

  test("suggests the publish an agent created outside a registry takes, and it works", async ({
    aireg,
  }) => {
    const drafts = join(work, "drafts");
    await mkdir(drafts, { recursive: true });
    const made = await aireg(["agent", "new", "planner", "--set", "description=Plan it."], {
      cwd: drafts,
    });
    expect(made.code, made.stderr).toBe(0);
    const next = /next\s+(aireg publish \S+) --to/.exec(made.stdout)?.[1];
    expect(next).toBe("aireg publish planner/AGENT.md");
    const sent = await aireg(["publish", "planner/AGENT.md", "--to", "team/data", "--yes"], {
      cwd: drafts,
    });
    expect(sent.code, sent.stderr).toBe(0);
    const unnamed = await aireg(["agent", "bump"], { cwd: drafts });
    expect(unnamed.stderr).toContain("`aireg agent bump` needs a name.");
  });

  test("sends only what changed since a revision", async ({ aireg, git }) => {
    await git.init(work);
    await git.commit(work, "base");
    await appendFile(join(work, "skills", "lint", "SKILL.md"), "Changed since.\n");

    const since = ["publish", "skills/*", "--to", "team/platform", "--changed-since", "HEAD"];
    const sent = await aireg([...since, "--yes"], { cwd: work });
    expect(sent.code, sent.stderr).toBe(0);
    expect(sent.stdout).toMatch(/update\s+platform\/skill\/lint/);
    expect(sent.stdout).not.toMatch(/deploy/);
  });
});
