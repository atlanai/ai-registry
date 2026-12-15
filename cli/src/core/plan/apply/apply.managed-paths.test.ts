import { symlinkSync } from "node:fs";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { exists } from "#core/fs/tree.ts";
import { emptyLock } from "#core/lock.ts";
import { roots as makeRoots, type Roots } from "#core/store/paths.ts";
import { emptyPlan } from "#test/kit/builders/plan.ts";
import { test } from "#test/kit/fixtures.ts";
import { apply } from "./apply.ts";
import { recover } from "./journal.ts";

let home: string;
let roots: Roots;
let source: string;
let outside: string;

test.beforeEach(async ({ tmp }) => {
  home = tmp;
  vi.stubEnv("AIREG_HOME", join(home, "aireg"));
  roots = makeRoots("project", join(home, "project"));
  source = join(home, "source");
  outside = join(home, "outside");
  await mkdir(roots.cwd);
  await mkdir(source);
  await mkdir(outside);
  await writeFile(join(source, "SKILL.md"), "synthetic skill");
  await writeFile(join(outside, "sentinel"), "keep");
});
afterEach(async () => {
  vi.unstubAllEnvs();
});

test("refuses a redirected .registry/artifacts before copying or journaling", async () => {
  const redirected = join(roots.cwd, ".registry", "artifacts");
  await mkdir(dirname(redirected), { recursive: true });
  await symlink(outside, redirected);
  const plan = emptyPlan();
  plan.actions.push({ kind: "clone", name: "demo", from: source, to: join(redirected, "demo") });

  await expect(
    apply({
      plan,
      roots,
      fetch: async () => {
        throw new Error("unexpected fetch");
      },
      env: process.env,
    }),
  ).rejects.toThrow(/symlink/i);
  expect(await readdir(outside)).toEqual(["sentinel"]);
  expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("keep");
  expect(await exists(roots.applyJournal)).toBe(false);
});

test("does not recover through a redirected artifact parent, and says so once", async () => {
  const parent = join(roots.artifacts, "acme");
  await mkdir(dirname(parent), { recursive: true });
  await symlink(outside, parent);
  await mkdir(dirname(roots.applyJournal), { recursive: true });
  await writeFile(roots.applyJournal, JSON.stringify({ writes: [join(parent, "sentinel")] }));

  const recovered = await recover(roots, emptyLock(), process.env);
  expect(recovered.removed).toEqual([]);
  expect(recovered.skipped).toEqual([
    { path: join(parent, "sentinel"), reason: expect.stringMatching(/symlink/i) },
  ]);
  expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("keep");
  // Cleared, so the next run is not stopped by the same entry again.
  expect(await exists(roots.applyJournal)).toBe(false);
  expect(await recover(roots, emptyLock(), process.env)).toEqual({ removed: [], skipped: [] });
});

test("rechecks a managed parent immediately before copying", async () => {
  await mkdir(roots.artifacts, { recursive: true });
  const parent = join(roots.artifacts, "acme");
  const plan = emptyPlan();
  plan.actions.push({ kind: "clone", name: "demo", from: source, to: join(parent, "demo") });
  await expect(
    apply({
      plan,
      roots,
      fetch: async () => {
        throw new Error("unexpected fetch");
      },
      env: process.env,
      onStep: () => symlinkSync(outside, parent),
    }),
  ).rejects.toThrow(/symlink/i);
  expect(await readdir(outside)).toEqual(["sentinel"]);
});
