import { mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";
import { authored, copyAuthored } from "#core/fs/tree.ts";
import { test } from "#test/kit/fixtures.ts";

// A file swapped for a link between the listing and the copy, which only a race produces.
const swapped = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock("#adapter/files.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#adapter/files.ts")>();
  return {
    ...actual,
    copyRegular: (root: string, path: string, to: string) =>
      path === swapped.path
        ? Promise.resolve({ kind: "refused", reason: "is a symlink" })
        : actual.copyRegular(root, path, to),
  };
});

let root: string;

test.beforeEach(async ({ tmp }) => {
  root = tmp;
});

describe("authored", () => {
  test("leaves dependency folders out, and names every file that may hold credentials", async () => {
    const skill = join(root, "skill");
    await mkdir(join(skill, "node_modules", "x"), { recursive: true });
    await mkdir(join(skill, "keys"), { recursive: true });
    await writeFile(join(skill, "node_modules", "x", "index.js"), "x");
    for (const name of [
      "SKILL.md",
      ".env",
      ".env.local",
      ".env.example",
      "credentials.json",
      "id_rsa",
      "id_rsa.pub",
      ".npmrc",
    ]) {
      await writeFile(join(skill, name), "x");
    }
    await writeFile(join(skill, "keys", "server.pem"), "x");

    const found = await authored(skill);
    expect(found.files.map((file) => file.path)).toEqual([
      ".env.example",
      "id_rsa.pub",
      "SKILL.md",
    ]);
    expect(found.irregular.map((entry) => entry.path)).toEqual([
      ".env",
      ".env.local",
      ".npmrc",
      "credentials.json",
      "id_rsa",
      "keys/server.pem",
    ]);
    expect(new Set(found.irregular.map((entry) => entry.reason))).toEqual(
      new Set(["may hold credentials"]),
    );
  });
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

  test("refuses a file that may hold credentials", async () => {
    const skill = join(root, "skill");
    await mkdir(skill);
    await writeFile(join(skill, ".env"), "TOKEN=x");
    expect(await copyAuthored(skill, join(root, "copy"))).toEqual({
      path: ".env",
      reason: "may hold credentials",
    });
  });
});
