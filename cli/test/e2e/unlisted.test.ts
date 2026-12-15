import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { parse } from "yaml";
import { registry } from "#test/kit/builders/registry.ts";
import { type Aireg, test as base } from "#test/kit/fixtures.ts";
import { lockPath, writeManifestIn } from "#test/kit/scope.ts";

const test = base;

/** `lint` installed by name and `format` and `notes` through their namespace; `extra` is not installed. */
async function installed(aireg: Aireg, project: string, market: string): Promise<void> {
  await registry(market, { name: "acme", slug: "acme" })
    .skill("acme/lint@1.0.0")
    .skill("acme/extra@1.0.0")
    .skill("tools/format@1.0.0")
    .skill("tools/notes@1.0.0")
    .write();
  // What `init --for claude` and `registry add` write, without running either.
  await writeManifestIn(
    project,
    `targets:\n  - claude\nregistries:\n  acme: ${JSON.stringify(market)}\nartifacts: []\n`,
  );
  for (const address of ["acme/skill/lint", "acme/tools"]) {
    const added = await aireg(["add", address, "-y"]);
    expect(added.code, added.stderr).toBe(0);
  }
}

/** Rewrites the registry's index to list only what `keep` passes, as a truncated publish would. */
async function listOnly(market: string, keep: (name: string) => boolean): Promise<void> {
  const path = join(market, "index.json");
  const index = JSON.parse(await readFile(path, "utf8")) as { entries: { name: string }[] };
  index.entries = index.entries.filter((entry) => keep(entry.name));
  await writeFile(path, `${JSON.stringify(index, null, 2)}\n`);
}

const skill = (project: string, name: string) =>
  join(project, ".claude", "skills", name, "SKILL.md");

async function lockedNames(project: string): Promise<string[]> {
  const lock = parse(await readFile(lockPath(project), "utf8")) as {
    artifacts: Record<string, unknown>;
  };
  return Object.keys(lock.artifacts).sort();
}

describe("a registry that stops listing an installed artifact", () => {
  test("keeps it when another is added or it is updated, and names the command that removes it", async ({
    aireg,
    project,
    tmp,
  }) => {
    const market = join(tmp, "market");
    await installed(aireg, project, market);
    await listOnly(market, (name) => name !== "notes");

    // Adding another artifact reads the registry again, which must not take this one out.
    const add = await aireg(["add", "acme/skill/extra", "-y"]);
    expect(add.code, add.stderr).toBe(0);
    expect(add.stderr).toContain('acme no longer lists "tools/notes", so it was kept.');
    expect(add.stderr).toContain("Run `aireg remove tools/notes` to take it out.");
    expect(existsSync(skill(project, "notes"))).toBe(true);
    expect(existsSync(skill(project, "extra"))).toBe(true);

    const update = await aireg(["update", "-y"]);
    expect(update.code).toBe(1);
    expect(update.stderr).toContain('acme no longer lists "tools/notes", so it was kept.');
    expect(existsSync(skill(project, "notes"))).toBe(true);
    expect(await lockedNames(project)).toEqual(["extra", "lint", "tools/format", "tools/notes"]);

    // The hint, run as printed, still takes it out.
    const removed = await aireg(["remove", "tools/notes", "-y"]);
    expect(removed.code, removed.stderr).toBe(0);
    expect(existsSync(skill(project, "notes"))).toBe(false);
    expect(await lockedNames(project)).toEqual(["extra", "lint", "tools/format"]);
    const again = await aireg(["update", "-y"]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stderr).not.toContain("no longer lists");
  });

  test("keeps everything when the listing is empty", async ({ aireg, project, tmp }) => {
    const market = join(tmp, "market");
    await installed(aireg, project, market);
    await listOnly(market, () => false);

    const update = await aireg(["update", "-y"]);
    expect(update.code).toBe(1);
    expect(update.stderr).toContain('acme lists no artifacts now, so "lint" was kept');
    expect(update.stderr).toContain(
      "Run `aireg remove lint`, `aireg remove tools/format` and `aireg remove tools/notes` to take them out.",
    );
    for (const name of ["lint", "format", "notes"]) {
      expect(existsSync(skill(project, name))).toBe(true);
    }
    expect(await lockedNames(project)).toEqual(["lint", "tools/format", "tools/notes"]);
  });
});

const body = (name: string) => `---\nname: ${name}\ndescription: Ships.\n---\nrun\n`;

function adapterSkill(name: string): string {
  const digest = createHash("sha256").update(body(name)).digest("hex");
  return [
    `{ id: 'skill_${name}', kind: 'skill', group: 'team', envelope: {`,
    "  apiVersion: 'aireg.sh/v1', kind: 'skill',",
    `  metadata: { name: '${name}', namespace: 'team', version: '1.0.0', description: 'Ships.' },`,
    `  files: [{ path: 'SKILL.md', digest: 'sha256:${digest}', size: ${Buffer.byteLength(body(name))},`,
    "    media_type: 'text/markdown', urls: ['x'] }] },",
    `  files: [{ path: 'SKILL.md', locator: '${name}', executable: false }] }`,
  ].join("\n");
}

// The adapter is loaded by each CLI run, so a file beside it says the registry deleted `fmt`.
function adapterSource(): string {
  return [
    "import { existsSync } from 'node:fs';",
    `const lint = ${adapterSkill("lint")};`,
    `const fmt = ${adapterSkill("fmt")};`,
    `const bodies = ${JSON.stringify({ lint: body("lint"), fmt: body("fmt") })};`,
    "export default {",
    "  id: 'drops', displayName: 'drops', protocol: 1, artifactKinds: ['skill'],",
    "  dispatch: { hosts: ['drops.example'] },",
    "  capabilities: { pinsSource: false },",
    "  connect: async () => ({",
    "    resolve: async () => existsSync(new URL('deleted', import.meta.url))",
    "      ? { artifacts: [lint], complete: true }",
    "      : { artifacts: [lint, fmt] },",
    "    fetch: async (_artifact, file) => new TextEncoder().encode(bodies[file.locator]),",
    "    close: async () => {},",
    "  }),",
    "};",
    "",
  ].join("\n");
}

const deletedTest = base.extend("deleted", async ({ home: { dir: home } }) => {
  const deleted = join(home, "deleted");
  await mkdir(join(home, ".aireg"), { recursive: true, mode: 0o700 });
  await writeFile(join(home, "drops.mjs"), adapterSource());
  await writeFile(
    join(home, ".aireg", "config.yml"),
    [
      "schemaVersion: 1",
      "revision: 0",
      "adapters:",
      `  drops: ${join(home, "drops.mjs")}`,
      "accounts: []",
      "jobs: []",
      "",
    ].join("\n"),
  );
  return deleted;
});

describe("an artifact deleted from a registry installed whole", () => {
  deletedTest(
    "is removed when the adapter says its listing is complete",
    async ({ aireg, project, deleted }) => {
      expect((await aireg(["init", "-y", "--for", "claude-code"])).code).toBe(0);
      const added = await aireg(["add", "https://drops.example", "--adapter", "drops", "-y"]);
      expect(added.code, added.stderr).toBe(0);
      const fmt = join(project, ".claude", "skills", "fmt", "SKILL.md");
      expect(existsSync(fmt)).toBe(true);

      await writeFile(deleted, "");
      const synced = await aireg(["sync", "-y"]);
      expect(synced.code, synced.stderr).toBe(0);
      expect(existsSync(fmt)).toBe(false);
      const lock = parse(await readFile(lockPath(project), "utf8")) as {
        artifacts: Record<string, unknown>;
      };
      expect(Object.keys(lock.artifacts)).toEqual(["team/lint"]);
    },
  );

  deletedTest("is kept as a conflict when edited here", async ({ aireg, project, deleted }) => {
    expect((await aireg(["init", "-y", "--for", "claude-code"])).code).toBe(0);
    expect((await aireg(["add", "https://drops.example", "--adapter", "drops", "-y"])).code).toBe(
      0,
    );
    const fmt = join(project, ".claude", "skills", "fmt", "SKILL.md");
    await appendFile(fmt, "mine\n");

    await writeFile(deleted, "");
    const synced = await aireg(["sync", "-y"]);
    const output = `${synced.stdout}${synced.stderr}`;
    expect(synced.code, output).toBe(3);
    expect(existsSync(fmt)).toBe(true);
    expect(output).toContain("edited here and deleted from the registry");
    // The adapter cannot publish and names nowhere else, so the hint offers a registry of your own.
    expect(output).toContain("keep yours by publishing it to a registry of your own");
  });
});
