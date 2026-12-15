import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { copyRegular, readRegular } from "./files.ts";

let root: string;

test.beforeEach(async ({ tmp }) => {
  root = tmp;
});

describe("reading and copying a registry file", () => {
  test("refuses a link anywhere on the way, and never writes over a file already there", async () => {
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

    await writeFile(join(root, "v", "a.md"), "a");
    await writeFile(join(root, "taken"), "keep");

    expect(await copyRegular(join(root, "v"), "leak.txt", join(root, "out"))).toEqual({
      kind: "refused",
      reason: "is a symlink",
    });
    expect(await readdir(root)).not.toContain("out");
    await expect(copyRegular(join(root, "v"), "a.md", join(root, "taken"))).rejects.toThrow(
      /EEXIST/,
    );
    expect(await readFile(join(root, "taken"), "utf8")).toBe("keep");
  });
});
