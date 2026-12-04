import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { journalsDir, stagedDigestsDir } from "./paths.ts";
import { cutoffs, installing, sweepStaging } from "./sweep.ts";

const DAY_MS = 86_400_000;

async function aged(path: string, days: number): Promise<void> {
  const at = new Date(Date.now() - days * DAY_MS);
  await utimes(path, at, at);
}

test("sweeps staged copies unused for a month and fetches abandoned a day", async ({ tmp }) => {
  const env = { ...process.env, AIREG_HOME: join(tmp, "aireg") };
  const dir = stagedDigestsDir(env);
  const name = (char: string) => char.repeat(64);
  const made = {
    unused: join(dir, name("a")),
    used: join(dir, name("b")),
    abandoned: join(dir, ".staging-abandoned"),
    fetching: join(dir, ".staging-fetching"),
    other: join(dir, "not-a-digest"),
  };
  for (const path of Object.values(made)) await mkdir(path, { recursive: true });
  await aged(made.unused, 31);
  await aged(made.used, 29);
  await aged(made.abandoned, 2);
  await aged(made.other, 90);

  expect(await sweepStaging(cutoffs(Date.now()), env)).toBe(2);
  expect((await readdir(dir)).sort()).toEqual([".staging-fetching", name("b"), "not-a-digest"]);
});

test("holds the sweep while an install may be applying, not for a crashed one", async ({ tmp }) => {
  const env = { ...process.env, AIREG_HOME: join(tmp, "aireg") };
  const at = cutoffs(Date.now());
  expect(await installing(at, env)).toBe(false);
  await mkdir(journalsDir(env), { recursive: true });
  const journal = join(journalsDir(env), "scope.json");
  await writeFile(journal, '{"writes":[]}');
  expect(await installing(at, env)).toBe(true);
  await aged(journal, 2);
  expect(await installing(at, env)).toBe(false);
});

test("clears a copy whose removal was cut short, as an abandoned fetch", async ({ tmp }) => {
  const env = { ...process.env, AIREG_HOME: join(tmp, "aireg") };
  const dir = stagedDigestsDir(env);
  const leftover = join(dir, ".staging-discard-x");
  await mkdir(join(leftover, "skills"), { recursive: true });
  await aged(leftover, 40);
  expect(await sweepStaging(cutoffs(Date.now()), env)).toBe(1);
  expect(await readdir(dir)).toEqual([]);
});
