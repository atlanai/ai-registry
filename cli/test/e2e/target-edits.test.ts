import { readdirSync } from "node:fs";
import { appendFile, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { beforeAll, describe, expect } from "vitest";
import { registry } from "#test/kit/builders/registry.ts";
import { type Aireg, type Git, fileTest as test } from "#test/kit/fixtures.ts";
import { lockPath, manifestPath } from "#test/kit/scope.ts";

let aireg: Aireg;
let git: Git;
let root: string;
let market: string;

test.beforeAll(async ({ aireg: run, git: gitIn, tmp }) => {
  [aireg, git, root, market] = [run, gitIn, tmp, join(tmp, "market")];
  const built = registry(market, { name: "acme", slug: "acme" });
  for (const version of ["1.0.0", "1.1.0"]) {
    built.skill(`platform/lint@${version}`, { body: `lint ${version}\n` });
  }
  built.skill("platform/fmt@1.0.0", { body: "fmt\n" });
  await built.write();
});

describe("a copy the target owns", () => {
  const copied = () => join(root, "copied");
  const run = (args: string[]) => aireg(args, { cwd: copied() });
  const targetCopy = async (): Promise<string> => {
    const root = join(copied(), ".claude");
    const found = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((path) => basename(path) === "SKILL.md" && path.includes("lint"))
      .map((path) => join(root, path))[0];
    if (found === undefined || found === "") throw new Error("no copied SKILL.md");
    return found;
  };

  beforeAll(async () => {
    await mkdir(copied(), { recursive: true });
    await git.init(copied());
    expect((await run(["init", "-y", "--for", "claude-code"])).code).toBe(0);
    expect((await run(["registry", "add", market, "--as", "acme"])).code).toBe(0);
    const added = await run(["add", "acme/platform/skill/lint@1.0.0", "--copy", "-y"]);
    expect(added.code, added.stderr).toBe(0);
    expect((await lstat(await targetCopy())).isSymbolicLink()).toBe(false);
  });

  test("sees an edit to the copy, and keeps it through an update", async () => {
    await appendFile(await targetCopy(), "My own note.\n");
    const seen = await run(["status"]);
    expect(seen.code).toBe(3);
    expect(seen.stdout).toMatch(/copy was edited after installation/);
    const moved = await run(["add", "acme/platform/skill/lint", "-y"]);
    expect(moved.stderr).toMatch(
      /was edited after installation in \.claude\/skills\/lint, so it was left as it is/,
    );
    expect(await readFile(await targetCopy(), "utf8")).toContain("My own note.");
  });

  test("keeps an edited copy on remove, and deletes it with --force", async () => {
    const kept = await run(["remove", "lint", "-y"]);
    expect(kept.code).toBe(3);
    expect(kept.stderr).toMatch(/lint has local edits, so nothing was removed\./);
    expect(await readFile(await targetCopy(), "utf8")).toContain("My own note.");
    const forced = await run(["remove", "lint", "-y", "--force"]);
    expect(forced.code, forced.stderr).toBe(0);
    await expect(targetCopy()).rejects.toThrow();
  });
});

describe("a folder of yours where a link would go", () => {
  const blocked = () => join(root, "blocked");
  const run = (args: string[]) => aireg(args, { cwd: blocked() });

  beforeAll(async () => {
    await mkdir(join(blocked(), ".claude", "skills", "lint"), { recursive: true });
    await writeFile(join(blocked(), ".claude", "skills", "lint", "SKILL.md"), "mine\n");
    await git.init(blocked());
    expect((await run(["init", "-y", "--for", "claude-code"])).code).toBe(0);
    expect((await run(["registry", "add", market, "--as", "acme"])).code).toBe(0);
  });

  test("is left alone, and status says the link is missing until it moves", async () => {
    const added = await run(["add", "acme/platform/skill/lint", "-y"]);
    expect(added.stderr).toMatch(/already holds something of yours/);
    // Counted by what it did, not what it planned.
    expect(added.stdout).not.toMatch(/installed/i);
    expect((await run(["install"])).stdout).toContain("Already up to date");
    const again = JSON.parse((await run(["install", "--json"])).stdout).data;
    expect(again).toMatchObject({ changed: 0, installed: [] });
    expect(again.kept).toEqual([
      { name: "lint", path: expect.stringMatching(/\.claude[\\/]skills[\\/]lint$/) },
    ]);
    const seen = await run(["status"]);
    expect(seen.code).toBe(3);
    expect(seen.stdout).toMatch(/missing +something of yours is at \.claude\/skills\/lint/);
    const json = JSON.parse((await run(["status", "--json"])).stdout);
    expect(json.data.artifacts[0].detail).toBe(
      "claude-code: something of yours is at .claude/skills/lint",
    );
    expect(await readFile(join(blocked(), ".claude", "skills", "lint", "SKILL.md"), "utf8")).toBe(
      "mine\n",
    );

    await rm(join(blocked(), ".claude", "skills", "lint"), { recursive: true });
    expect((await run(["install"])).code).toBe(0);
    expect((await run(["status"])).code).toBe(0);
  });
});

describe("a folder of yours named like an artifact a whole registry brings", () => {
  const YOURS = "a folder of yours with this name is in use";
  const at = (name: string) => join(root, name);
  const run = (dir: string, args: string[]) => aireg(args, { cwd: at(dir) });
  const own = (dir: string) => join(at(dir), ".claude", "skills", "lint");

  beforeAll(async () => {
    for (const dir of ["yours", "named"]) {
      await mkdir(own(dir), { recursive: true });
      await writeFile(join(own(dir), "SKILL.md"), "mine\n");
      await git.init(at(dir));
      expect((await run(dir, ["init", "-y", "--for", "claude-code"])).code).toBe(0);
      expect((await run(dir, ["registry", "add", market, "--as", "acme"])).code).toBe(0);
    }
  });

  test("wins, as in sync, so install and update leave the name out until it moves", async () => {
    const added = await run("yours", ["add", "acme", "-y"]);
    expect(added.code, added.stderr).toBe(0);
    expect(added.stderr).toMatch(/"platform\/lint" is left out: a folder of yours with this name/);
    expect(added.stderr).toContain("Move your folder and run `aireg update` to install it.");
    for (const again of [
      ["install", "--json"],
      ["update", "-y", "--json"],
    ]) {
      const ran = await run("yours", again);
      expect(ran.code, ran.stderr).toBe(0);
      expect(JSON.parse(ran.stdout).data).toMatchObject({ changed: 0, installed: [], kept: [] });
    }
    const synced = JSON.parse((await run("yours", ["sync", "--dry-run", "--json"])).stdout).data;
    expect(synced.kept).toEqual([expect.objectContaining({ name: "lint" })]);
    expect((await run("yours", ["outdated", "--json"])).code).toBe(0);
    expect(await readFile(join(own("yours"), "SKILL.md"), "utf8")).toBe("mine\n");

    await rm(own("yours"), { recursive: true });
    expect((await run("yours", ["outdated"])).stdout).toMatch(/lint\s+acme\s+new/);
    const moved = JSON.parse((await run("yours", ["update", "-y", "--json"])).stdout).data;
    expect(moved.installed).toEqual(["platform/lint"]);
  });

  test("is no reason to warn once you name the artifact, and its lock row then keeps it", async () => {
    expect((await run("named", ["add", "acme", "-y"])).code).toBe(0);
    const named = await run("named", ["add", "acme/platform/skill/lint", "-y"]);
    expect(named.code, named.stderr).toBe(0);
    expect(named.stderr).not.toContain(YOURS);

    // With the ref gone the lock row stays, so update keeps it rather than give way.
    const manifest = await readFile(manifestPath(at("named")), "utf8");
    const whole = manifest.split("\n").filter((line) => !line.includes("skill/lint"));
    expect(whole.length).toBeLessThan(manifest.split("\n").length);
    await writeFile(manifestPath(at("named")), whole.join("\n"));
    const updated = await run("named", ["update", "-y", "--json"]);
    expect(updated.code, updated.stderr).toBe(0);
    expect(JSON.parse(updated.stdout).data).toMatchObject({ changed: 0 });
    expect(updated.stderr).not.toContain(YOURS);
    expect(await readFile(lockPath(at("named")), "utf8")).toMatch(/^ {2}platform\/lint:/m);
  });

  test("still installs one a dependency needs, under the name the whole registry gives it", async () => {
    const kit = join(root, "kit");
    const built = registry(kit, { name: "kit", slug: "kit" });
    built.skill("tools/lint@1.0.0", { body: "lint\n" });
    built.skill("tools/fmt@1.0.0", { body: "fmt\n", dependsOn: ["tools/skill/lint@1.0.0"] });
    await built.write();
    await mkdir(own("needed"), { recursive: true });
    await writeFile(join(own("needed"), "SKILL.md"), "mine\n");
    await git.init(at("needed"));
    expect((await run("needed", ["init", "-y", "--for", "claude-code"])).code).toBe(0);
    expect((await run("needed", ["registry", "add", kit, "--as", "kit"])).code).toBe(0);
    const added = await run("needed", ["add", "kit", "-y"]);
    expect(added.code, added.stderr).toBe(0);
    expect(added.stderr).not.toContain(YOURS);
    const lock = await readFile(lockPath(at("needed")), "utf8");
    expect(lock).toMatch(/^ {2}tools\/lint:/m);
  });

  test("never takes out one already installed, when a clash renames it to your folder's name", async () => {
    const kit = join(root, "twins");
    const built = registry(kit, { name: "kit", slug: "kit" });
    built.skill("alpha/lint@1.0.0", { body: "alpha\n" });
    built.skill("beta/lint@1.0.0", { body: "beta\n" });
    await built.write();
    const dir = at("renamed");
    await git.init(dir);
    expect((await run("renamed", ["init", "-y", "--for", "claude-code,codex"])).code).toBe(0);
    expect((await run("renamed", ["registry", "add", kit, "--as", "kit"])).code).toBe(0);
    expect((await run("renamed", ["add", "kit/alpha", "--for", "claude-code", "-y"])).code).toBe(0);
    expect((await run("renamed", ["add", "kit/beta", "--for", "codex", "-y"])).code).toBe(0);
    const mine = join(dir, ".claude", "skills", "beta-lint");
    await mkdir(mine, { recursive: true });
    await writeFile(join(mine, "SKILL.md"), "mine\n");

    // Both now go to every target, where only one can be `lint`.
    const manifest = await readFile(manifestPath(dir), "utf8");
    const everywhere = `${manifest.slice(0, manifest.indexOf("artifacts:"))}artifacts:\n  - kit/alpha\n  - kit/beta\n`;
    await writeFile(manifestPath(dir), everywhere);
    const updated = await run("renamed", ["update", "-y"]);
    expect(updated.code, updated.stderr).toBe(0);
    expect(updated.stderr).not.toContain(YOURS);
    expect(await readFile(lockPath(dir), "utf8")).toMatch(/^ {2}beta-lint:/m);
    expect(await readFile(join(dir, ".agents/skills/beta-lint/SKILL.md"), "utf8")).toContain(
      "beta",
    );
    expect(await readFile(join(mine, "SKILL.md"), "utf8")).toBe("mine\n");
    const again = JSON.parse((await run("renamed", ["update", "-y", "--json"])).stdout).data;
    expect(again).toMatchObject({ changed: 0 });
  });

  test("names your user scope in the hint there", async ({ home }) => {
    const mine = join(home.dir, ".claude", "skills", "lint");
    await mkdir(mine, { recursive: true });
    await writeFile(join(mine, "SKILL.md"), "mine\n");
    expect((await run("yours", ["registry", "add", market, "--as", "acme", "-g"])).code).toBe(0);
    const added = await run("yours", ["add", "acme", "-g", "-y", "--no-auto-update"]);
    expect(added.code, added.stderr).toBe(0);
    expect(added.stderr).toContain("Move your folder and run `aireg update -g` to install it.");
  });
});
