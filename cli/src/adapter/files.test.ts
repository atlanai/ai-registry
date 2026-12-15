import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { readRegular } from "./files.ts";

let root: string;

test.beforeEach(async ({ tmp }) => {
  root = tmp;
});

describe("readRegular", () => {
  test("reads a file inside the root, and refuses a link anywhere on the way to one", async () => {
    await mkdir(join(root, "v", "scripts"), { recursive: true });
    await writeFile(join(root, "v", "scripts", "run.sh"), "echo hi");
    await writeFile(join(root, "secret"), "x");
    await symlink(join(root, "secret"), join(root, "v", "leak.txt"));
    await symlink(join(root, "v", "scripts"), join(root, "v", "linked"));

    const read = await readRegular(join(root, "v"), "scripts/run.sh");
    expect(read.kind === "file" && read.bytes.toString()).toBe("echo hi");
    expect(await readRegular(join(root, "v"), "leak.txt")).toEqual({
      kind: "refused",
      reason: "is a symlink",
    });
    expect(await readRegular(join(root, "v"), "linked/run.sh")).toEqual({
      kind: "refused",
      reason: "is a symlink",
    });
    expect(await readRegular(join(root, "v"), "gone.md")).toEqual({ kind: "missing" });
    await expect(readRegular(join(root, "v"), "../secret")).rejects.toThrow(/not a path inside/);
  });
});
