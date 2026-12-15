import { lstat, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import type { RemovableRoots } from "#core/plan/removable.ts";
import { test } from "#test/kit/fixtures.ts";
import { moveAside } from "./claim.ts";

let root: string;
let roots: RemovableRoots;

test.beforeEach(async ({ tmp }) => {
  root = tmp;
  roots = { scope: "project", cwd: root, artifacts: join(root, ".registry", "artifacts") };
});

async function skill(dir: string, body: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), body);
  return dir;
}

describe("moveAside", () => {
  test("leaves a copy reached through a target folder that is a link", async () => {
    const outside = await skill(join(root, "outside/hello"), "same\n");
    await mkdir(join(root, ".claude"), { recursive: true });
    await symlink(join(root, "outside"), join(root, ".claude/skills"));
    const moved = await moveAside(
      "skill",
      "hello",
      [{ from: join(root, ".claude/skills/hello"), target: "claude-code" }],
      roots,
      "20260924T120000Z",
    );
    expect(moved).toEqual([]);
    expect((await lstat(join(outside, "SKILL.md"))).isFile()).toBe(true);
  });
});
