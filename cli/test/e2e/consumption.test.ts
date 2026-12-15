import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { registry } from "#test/kit/builders/registry.ts";
import { type Aireg, type Git, fileTest as test } from "#test/kit/fixtures.ts";

let aireg: Aireg;
let git: Git;
let root: string;
let market: string;
let project: string;
let outside: string;
let home: string;

/** Republishes the whole root, which is how a registry gains artifacts and versions. */
async function publish(artifacts: Record<string, string[]>): Promise<void> {
  const built = registry(market, { name: "acme", slug: "acme" });
  for (const [path, versions] of Object.entries(artifacts)) {
    const name = path.split("/")[1];
    for (const version of versions)
      built.skill(`${path}@${version}`, { body: `${name} ${version}\n` });
  }
  await built.write();
}

const read = (path: string) => readFile(join(project, path), "utf8");

test.beforeAll(async ({ aireg: run, git: gitIn, tmp, project: dir, home: { dir: homeDir } }) => {
  [aireg, git, root, project, home] = [run, gitIn, tmp, dir, homeDir];
  market = join(root, "market");
  outside = join(root, "outside");
  await Promise.all([mkdir(join(project, "src"), { recursive: true }), mkdir(outside)]);
  await git.init(project);
  await publish({ "platform/lint": ["1.0.0", "1.1.0"], "data/profile": ["0.4.0"] });
});

describe("consuming a registry like a package manager", () => {
  test("declares a registry for the user from outside any project", async () => {
    expect((await aireg(["registry", "add", market, "--as", "acme"], { cwd: outside })).code).toBe(
      0,
    );
    expect(await readFile(join(home, ".registry", "manifest.yml"), "utf8")).toContain("acme:");
  });

  test("installs into the repository around it, recording the user's alias there", async () => {
    const added = await aireg(["add", "acme/platform", "-y"], { cwd: join(project, "src") });
    expect(added.code, added.stderr).toBe(0);
    expect(existsSync(join(project, "src", ".registry"))).toBe(false);
    expect(await read(".registry/manifest.yml")).toContain(`acme: ${market}`);
    // Targets look one level deep, so a namespaced skill is linked flat.
    expect((await lstat(join(project, ".claude", "skills", "lint"))).isSymbolicLink()).toBe(true);
  });

  test("holds a pin written beside a whole namespace, in one row", async () => {
    expect((await aireg(["add", "acme/platform/skill/lint@1.0.0", "-y"])).code).toBe(0);
    const listed = await aireg(["list"]);
    expect(listed.stdout).toMatch(/ lint\s+skill\s+1\.0\.0 pinned\s+acme/);
    expect(listed.stdout.match(/lint/g)).toHaveLength(1);
  });

  test("takes what the namespace gained, and leaves the pin", async () => {
    await publish({
      "platform/lint": ["1.0.0", "1.1.0", "1.2.0"],
      "platform/changelog": ["0.1.0"],
      "data/profile": ["0.4.0"],
    });
    expect((await aireg(["update", "-y"])).code).toBe(0);
    const listed = await aireg(["list"]);
    expect(listed.stdout).toMatch(/ changelog\s+skill/);
    expect(listed.stdout).toMatch(/ lint\s+skill\s+1\.0\.0 pinned\s+acme/);
  });

  test("reports an edit to an installed skill, publishes it only when the run opts in, and records what it sent", async () => {
    await appendFile(
      join(project, ".claude", "skills", "changelog", "SKILL.md"),
      "Group by label.\n",
    );
    const versions = () =>
      readFile(
        join(market, "artifacts", "platform", "skill", "changelog", "versions.json"),
        "utf8",
      );

    expect((await aireg(["sync"])).code).toBe(3);
    expect(await versions()).not.toContain("0.1.1");

    const sent = await aireg(["sync", "--publish", "on"]);
    expect(sent.code, sent.stderr).toBe(0);
    expect(await versions()).toContain("0.1.1");
    expect(sent.stderr).not.toContain("was edited after installation");
    // The copy is what was published, so the lock moves to it and nothing is left to sync.
    expect(await read(".registry/manifest.lock.yml")).toMatch(/changelog:[\s\S]*?version: 0\.1\.1/);
    expect((await aireg(["sync"])).code).toBe(0);
  });

  test("removes by the address it was added with", async () => {
    const removed = await aireg(["remove", "acme/platform/skill/lint", "-y"]);
    expect(removed.code, removed.stderr).toBe(0);
    const manifest = await read(".registry/manifest.yml");
    expect(manifest).not.toContain("acme/platform/skill/lint");
    // The namespace keeps taking what it publishes, minus what was removed.
    expect(manifest).toMatch(/exclude:\n\s+- skill\/lint/);
    const readded = await aireg([
      "add",
      "acme/platform",
      "--select",
      "lint",
      "--dry-run",
      "--json",
    ]);
    expect(JSON.parse(readded.stdout).data.installed).toEqual(["platform/lint"]);
    const listed = (await aireg(["list"])).stdout;
    expect(listed).not.toContain("lint");
    expect(listed).toContain("changelog");
    // A newer lint is published, but the namespace leaves it out, so it is not an update.
    expect((await aireg(["outdated"])).stdout).not.toMatch(/ lint\s/);
  });
});
