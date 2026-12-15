import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { exists } from "#core/fs/tree.ts";
import { type BackupItem, listBackups, moveToBackup } from "#core/store/backups.ts";
import { roots as makeRoots, type Roots } from "#core/store/paths.ts";
import { resolveTargets } from "#core/target/table.ts";
import { test } from "#test/kit/fixtures.ts";
import { putBack, standing } from "./restore.ts";

async function skill(at: string, text = "mine\n"): Promise<void> {
  await mkdir(at, { recursive: true });
  await writeFile(join(at, "SKILL.md"), text);
}

/** Moves a person's skill aside as an apply does, and returns the item `backup list` shows. */
async function backedUp(roots: Roots, from: string, within: string): Promise<BackupItem> {
  await moveToBackup(from, roots, "20261019T000000Z", within);
  const [run] = await listBackups(roots);
  return run?.items[0] as BackupItem;
}

describe("putBack", () => {
  test("never overwrites a taken path unless told to move it aside", async ({ home }) => {
    const roots = makeRoots("user", home.dir);
    const from = join(home.dir, ".claude", "skills", "lint");
    await skill(from, "old\n");
    const item = await backedUp(roots, from, "claude-code/skills/lint");
    await skill(from, "new\n");
    const table = resolveTargets(process.env);

    expect(await standing(item, table, roots, process.env)).toEqual({ state: "taken", to: from });
    await expect(putBack(item, from, roots, process.env)).rejects.toThrow(/is taken/);
    expect(await readFile(join(from, "SKILL.md"), "utf8")).toBe("new\n");

    const done = await putBack(item, from, roots, process.env, () => "20261020T000000Z");
    const aside = join(roots.artifacts, "..", "backups", "20261020T000000Z", "claude-code");
    expect(done).toEqual({ to: from, replaced: join(aside, "skills", "lint") });
    expect(await readFile(join(from, "SKILL.md"), "utf8")).toBe("old\n");
    expect(await readFile(join(aside, "skills", "lint", "SKILL.md"), "utf8")).toBe("new\n");
  });

  test("refuses to write through a target folder that is a link", async ({ home, tmp }) => {
    const roots = makeRoots("user", home.dir);
    const from = join(home.dir, ".claude", "skills", "lint");
    await skill(from);
    const item = await backedUp(roots, from, "claude-code/skills/lint");
    const outside = join(tmp, "outside");
    await mkdir(outside, { recursive: true });
    // The move left `skills` empty; a link to elsewhere takes its place.
    await rm(join(home.dir, ".claude", "skills"), { recursive: true });
    await symlink(outside, join(home.dir, ".claude", "skills"));
    const table = resolveTargets(process.env);

    expect((await standing(item, table, roots, process.env)).state).toBe("refused");
    await expect(putBack(item, from, roots, process.env)).rejects.toThrow(/Refusing to restore/);
    expect(await exists(join(outside, "lint"))).toBe(false);
    expect(await exists(item.path)).toBe(true);
  });
});
