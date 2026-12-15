import { mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { copyAuthored } from "#core/fs/tree.ts";
import { test } from "#test/kit/fixtures.ts";

let root: string;

test.beforeEach(async ({ tmp }) => {
  root = tmp;
});

describe("copyAuthored", () => {
  test("refuses a link inside the folder and copies nothing", async () => {
    const skill = join(root, "skill");
    await mkdir(skill);
    await writeFile(join(skill, "SKILL.md"), "body");
    await writeFile(join(root, "creds.txt"), "CANARY");
    await symlink(join(root, "creds.txt"), join(skill, "notes.md"));

    expect(await copyAuthored(skill, join(root, "copy"))).toEqual({
      path: "notes.md",
      reason: "is a symlink",
    });
    await expect(stat(join(root, "copy"))).rejects.toThrow();
  });

  test("refuses a folder or file that is itself a link", async () => {
    await mkdir(join(root, "real"));
    await writeFile(join(root, "real", "SKILL.md"), "body");
    await symlink(join(root, "real"), join(root, "skill"));
    await symlink(join(root, "real", "SKILL.md"), join(root, "agent.md"));

    for (const source of ["skill", "agent.md"]) {
      expect(await copyAuthored(join(root, source), join(root, "copy"))).toEqual({
        path: "",
        reason: "is a symlink",
      });
    }
  });
});
