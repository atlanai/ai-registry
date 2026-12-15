import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { inspect } from "./link.ts";

let root: string;

test.beforeEach(async ({ tmp }) => {
  root = tmp;
});

describe("fan-out links", () => {
  test("does not mistake a person's folder for one", async () => {
    const mine = join(root, "mine");
    await mkdir(mine);
    await writeFile(join(mine, "SKILL.md"), "x");
    expect(await inspect(mine)).toEqual({ exists: true, isLink: false, target: undefined });
    const mixed = join(root, "mixed");
    await mkdir(mixed);
    await symlink(join(root, "a", "one"), join(mixed, "one"));
    await symlink(join(root, "b", "two"), join(mixed, "two"));
    expect((await inspect(mixed)).isLink).toBe(false);
    const empty = join(root, "empty");
    await mkdir(empty);
    expect((await inspect(empty)).isLink).toBe(false);
  });
});
