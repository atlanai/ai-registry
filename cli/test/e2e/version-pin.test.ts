import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { parse } from "yaml";
import { registry } from "#test/kit/builders/registry.ts";
import { type Aireg, fileTest as test } from "#test/kit/fixtures.ts";
import { lockPath, manifestPath } from "#test/kit/scope.ts";

let aireg: Aireg;
let root: string;
let market: string;
let project: string;

/** Republishes the whole root, which is how a registry gains a version. */
async function publish(
  versions: readonly string[],
  lint: { rewrite?: string; yank?: string } = {},
): Promise<void> {
  const built = registry(market, { name: "acme", slug: "acme" });
  for (const version of versions) {
    const extra = version === lint.rewrite ? " rewritten" : "";
    built.skill(`acme/lint@${version}`, { body: `body ${version}${extra}\n` });
  }
  for (const version of versions)
    built.skill(`acme/format@${version}`, { body: `body ${version}\n` });
  if (lint.yank !== undefined && versions.includes(lint.yank)) {
    built.yank(`acme/lint@${lint.yank}`, "broken");
  }
  await built.write();
}

const installed = (name = "lint") =>
  readFile(join(project, ".claude", "skills", name, "SKILL.md"), "utf8");
const manifest = () => readFile(manifestPath(project), "utf8");
const lockedRow = async (name: string) => {
  const lock = parse(await readFile(lockPath(project), "utf8")) as {
    artifacts: Record<string, { version?: string; content?: string }>;
  };
  return lock.artifacts[name];
};
const lockedVersion = async (name = "lint") => (await lockedRow(name))?.version;
const lockedContent = async (name = "lint") => (await lockedRow(name))?.content;
/** A checkout that commits the lock but not what it installs, as CI sees it. */
const withoutCopies = async () => {
  await rm(join(project, ".registry", "artifacts"), { recursive: true, force: true });
  await rm(join(project, ".claude", "skills"), { recursive: true, force: true });
};

test.beforeAll(async ({ aireg: run, tmp, project: dir }) => {
  [aireg, root, market, project] = [run, tmp, join(tmp, "market"), dir];
  await mkdir(join(project, ".claude"), { recursive: true });

  await publish(["1.0.0", "1.1.0", "2.0.0"]);
  expect((await aireg(["init", "-y"])).code).toBe(0);
  expect((await aireg(["registry", "add", market, "--as", "acme"])).code).toBe(0);
});

// A version is asked for in the manifest and answered in the lock, so these
// assert both: what the manifest holds, and which bytes arrived.
describe("a version a project asks for", () => {
  test("installs the one named, not the newest", async () => {
    expect((await aireg(["add", "acme/skill/lint@1.0.0", "-y"])).code).toBe(0);
    expect(await installed()).toContain("body 1.0.0");
    expect(await manifest()).toContain("acme/acme/skill/lint@1.0.0");
    expect(await lockedVersion()).toBe("1.0.0");
  });

  test("holds that version when the registry publishes a newer one", async () => {
    await publish(["1.0.0", "1.1.0", "2.0.0", "3.0.0"]);
    const update = await aireg(["update", "-y"]);
    expect(update.code).toBe(0);
    // Silence here would read exactly like an update that worked.
    expect(update.stderr).toContain("stays at 1.0.0");
    expect(await installed()).toContain("body 1.0.0");
    expect(await lockedVersion()).toBe("1.0.0");
  });

  test("tracks latest again once the pin is dropped", async () => {
    expect((await aireg(["add", "acme/skill/lint", "-y"])).code).toBe(0);
    expect(await manifest()).not.toContain("@");
    expect(await installed()).toContain("body 3.0.0");
    expect(await lockedVersion()).toBe("3.0.0");
  });

  test("follows the registry forward when nothing is pinned", async () => {
    await publish(["1.0.0", "1.1.0", "2.0.0", "3.0.0", "4.0.0"]);
    expect((await aireg(["update", "-y"])).code).toBe(0);
    expect(await installed()).toContain("body 4.0.0");
    expect(await lockedVersion()).toBe("4.0.0");
  });

  test("refuses a version the registry does not publish, and changes nothing", async () => {
    const before = await manifest();
    expect((await aireg(["add", "acme/skill/lint@9.9.9", "-y"])).code).toBe(1);
    expect(await manifest()).toBe(before);
    expect(await installed()).toContain("body 4.0.0");
  });

  test("refuses to pin anything broader than one artifact", async () => {
    for (const ref of ["acme@1.0.0", "acme/acme@1.0.0"]) {
      expect((await aireg(["add", ref, "-y"])).code).toBe(2);
    }
  });
});

describe("installing from the lock", () => {
  test("installs a checkout without copies under --frozen, and leaves the lock as it was", async () => {
    const before = await readFile(lockPath(project), "utf8");
    await withoutCopies();
    expect((await aireg(["install", "--frozen", "-y"])).code).toBe(0);
    expect(await installed()).toContain("body 4.0.0");
    expect(await readFile(lockPath(project), "utf8")).toBe(before);
  });

  test("fails --frozen once the lock would change", async () => {
    const before = await manifest();
    await writeFile(
      manifestPath(project),
      before.replace("acme/acme/skill/lint", "acme/acme/skill/lint@3.0.0"),
    );
    try {
      expect((await aireg(["install", "--frozen", "-y"])).code).toBe(3);
    } finally {
      await writeFile(manifestPath(project), before);
    }
  });

  test("moves only the artifact update names", async () => {
    expect((await aireg(["add", "acme/skill/format", "-y"])).code).toBe(0);
    await publish(["1.0.0", "1.1.0", "2.0.0", "3.0.0", "4.0.0", "5.0.0", "6.0.0"]);
    expect((await aireg(["update", "lint", "-y"])).code).toBe(0);
    expect(await lockedVersion("lint")).toBe("6.0.0");
    expect(await lockedVersion("format")).toBe("4.0.0");
  });

  test("keeps other bytes under a version the lock holds as locked, and installs the rest", async () => {
    const versions = ["1.0.0", "1.1.0", "2.0.0", "3.0.0", "4.0.0", "5.0.0", "6.0.0"];
    const locked = await lockedContent();
    await publish(versions, { rewrite: "6.0.0" });
    const update = await aireg(["update", "-y"]);
    expect(update.code).toBe(1);
    expect(update.stderr).toContain('different content for "lint" 6.0.0');
    expect(update.stderr).toContain("may be tampering");
    expect(await lockedVersion("format")).toBe("6.0.0");
    expect(await installed()).not.toContain("rewritten");
    expect(await lockedContent()).toBe(locked);
    await publish(versions);
  });

  test("installs only the files a version describes, and follows no link", async () => {
    const dir = join(market, "artifacts", "acme", "skill", "lint", "6.0.0");
    await writeFile(join(root, "secret"), "private key");
    await symlink(join(root, "secret"), join(dir, "leak.txt"));
    await writeFile(join(dir, "added.sh"), "undescribed");
    await withoutCopies();
    try {
      expect((await aireg(["install", "-y"])).code).toBe(0);
      expect(await readdir(join(project, ".claude", "skills", "lint"))).toEqual(["SKILL.md"]);
    } finally {
      await rm(join(dir, "leak.txt"));
      await rm(join(dir, "added.sh"));
    }
  });

  test("refuses a lockfile with merge conflict markers, and leaves it alone", async () => {
    const conflicted = `<<<<<<< HEAD\n${await readFile(lockPath(project), "utf8")}`;
    await writeFile(lockPath(project), conflicted);
    for (const command of ["status", "install"]) {
      const result = await aireg([command, "-y"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("merge conflict");
    }
    expect(await readFile(lockPath(project), "utf8")).toBe(conflicted);
  });
});
