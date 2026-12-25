import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { beforeEach, describe, expect } from "vitest";
import { exists } from "#core/fs/tree.ts";
import { roots as makeRoots, type Roots, stagingPath } from "#core/store/paths.ts";
import { test } from "#test/kit/fixtures.ts";
import { removal, removeContained } from "./removable.ts";

let root: string;
let project: string;
let outside: string;
let roots: Roots;
let env: NodeJS.ProcessEnv;

test.beforeEach(async ({ tmp }) => {
  root = tmp;
  project = join(root, "proj");
  outside = join(root, "shared");
  await mkdir(project, { recursive: true });
  await mkdir(join(outside, "skills", "keys"), { recursive: true });
  await writeFile(join(outside, "skills", "keys", "id"), "canary\n");
  env = { HOME: root, AIREG_HOME: join(root, ".aireg"), AIREG_USER_SCOPE: join(root, ".registry") };
  roots = makeRoots("project", project, env);
});

const how = (path: string, at: Roots = roots) => removal(path, at, env).how;

describe("removal through a target directory that is a link", () => {
  test("refuses a folder reached through `.claude -> outside`", async () => {
    await symlink(outside, join(project, ".claude"));
    const keys = join(project, ".claude", "skills", "keys");
    expect(how(keys)).toBe("refuse");
    expect(how(join(outside, "skills", "keys"))).toBe("refuse");
    await expect(removeContained(keys, roots, env)).rejects.toThrow(/symlink/);
    expect(await exists(join(outside, "skills", "keys", "id"))).toBe(true);
  });

  test("refuses every path through a target the manifest does not target, `.cursor/skills -> /`", async () => {
    await mkdir(join(project, ".cursor"));
    await symlink("/", join(project, ".cursor", "skills"));
    const keys = join(outside, "skills", "keys");
    for (const path of [keys, "../..", join(".cursor", "skills", relative("/", keys))]) {
      expect(how(path), path).toBe("refuse");
      await removeContained(path, roots, env).catch(() => {});
    }
    expect(await exists(join(keys, "id"))).toBe(true);
  });
});

describe("removal in the user scope", () => {
  let user: Roots;
  beforeEach(() => {
    user = makeRoots("user", root, env);
  });

  test("refuses paths through `~/.cursor/skills -> /`", async () => {
    await mkdir(join(root, ".cursor"));
    await symlink("/", join(root, ".cursor", "skills"));
    const keys = join(outside, "skills", "keys");
    for (const path of [keys, join(root, ".cursor", "skills", relative("/", keys))]) {
      expect(how(path, user), path).toBe("refuse");
      await removeContained(path, user, env).catch(() => {});
    }
    expect(await exists(join(keys, "id"))).toBe(true);
  });
});

describe("shared global staging cache (#357)", () => {
  // #357: removable.ts currently includes stagingDir(env) in boundaries(), allowing
  // scope-level removal and recovery to delete shared content-addressed cache entries.
  test.fails("refuses paths inside the shared global staging cache", async () => {
    const shared = stagingPath(`sha256:${"a".repeat(64)}`, env);
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, "SKILL.md"), "shared cache\n");

    expect(removal(shared, roots, env).how).toBe("refuse");
    await expect(removeContained(shared, roots, env)).rejects.toThrow();
    expect(await exists(join(shared, "SKILL.md"))).toBe(true);
  });
});
