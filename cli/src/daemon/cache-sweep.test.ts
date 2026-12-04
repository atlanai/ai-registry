import { mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { ID as GIT_ID } from "#adapters/git/api.ts";
import { nullLogger } from "#core/log/logger.ts";
import { CACHE_CLOCK_FILE } from "#core/product.ts";
import { adapterCacheDir, journalsDir, stagedDigestsDir, stateDir } from "#core/store/paths.ts";
import { test } from "#test/kit/fixtures.ts";
import { CacheSweep } from "./cache-sweep.ts";

const DAY_MS = 86_400_000;

async function oldDigest(): Promise<string> {
  const dir = join(stagedDigestsDir(), "e".repeat(64));
  await mkdir(dir, { recursive: true });
  const at = new Date(Date.now() - 40 * DAY_MS);
  await utimes(dir, at, at);
  return dir;
}

test("sweeps once a day, never while the daemon is running a job", async ({ home: _, tmp }) => {
  let busy = true;
  const sweep = new CacheSweep(nullLogger(), () => busy, tmp);
  const digest = await oldDigest();
  expect(await sweep.sweep()).toBeUndefined();
  expect((await stat(digest)).isDirectory()).toBe(true);

  busy = false;
  const now = Date.now();
  // The first sweep starts the clock: a copy last marked before it is not yet judged unused.
  expect(await sweep.sweep(now)).toEqual({ staging: 0, snapshots: 0 });
  expect((await stat(digest)).isDirectory()).toBe(true);
  expect(await sweep.sweep(now + DAY_MS / 2)).toBeUndefined();
  expect(await sweep.sweep(now + 31 * DAY_MS)).toEqual({ staging: 1, snapshots: 0 });
  await oldDigest();
  expect(await sweep.sweep(now + 32 * DAY_MS)).toEqual({ staging: 1, snapshots: 0 });
});

test("starts on a timer that a closing daemon stops", async ({ home: _, tmp }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  try {
    const sweep = new CacheSweep(nullLogger(), () => false, tmp);
    const swept = vi.spyOn(sweep, "sweep").mockResolvedValue(undefined);
    sweep.start();
    vi.advanceTimersByTime(60_000);
    expect(swept).toHaveBeenCalledTimes(1);
    sweep.stop();
    vi.advanceTimersByTime(2 * 60 * 60_000);
    expect(swept).toHaveBeenCalledTimes(1);
    expect(await readdir(adapterCacheDir(GIT_ID)).catch(() => [])).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("starts its clock at the first check, even one an install defers", async ({
  home: _,
  tmp,
}) => {
  const sweep = new CacheSweep(nullLogger(), () => false, tmp);
  const digest = await oldDigest();
  const now = Date.now();
  // An install whose journal is fresh holds the sweep back, but not the clock.
  await mkdir(journalsDir(), { recursive: true });
  await writeFile(join(journalsDir(), "scope.json"), '{"writes":[]}');
  expect(await sweep.sweep(now)).toBeUndefined();
  expect(Number(await readFile(join(stateDir(), CACHE_CLOCK_FILE), "utf8"))).toBe(now);
  const aged = new Date(now - 2 * DAY_MS);
  await utimes(join(journalsDir(), "scope.json"), aged, aged);
  expect(await sweep.sweep(now + 31 * DAY_MS)).toEqual({ staging: 1, snapshots: 0 });
  await expect(stat(digest)).rejects.toThrow();
});

test("never moves its clock back, so a clock that ran ahead only delays sweeps", async ({
  home: _,
  tmp,
}) => {
  await mkdir(stateDir(), { recursive: true });
  const now = Date.now();
  const ahead = String(now + 10 * DAY_MS);
  await writeFile(join(stateDir(), CACHE_CLOCK_FILE), ahead);
  const sweep = new CacheSweep(nullLogger(), () => false, tmp);
  await oldDigest();
  expect(await sweep.sweep(now)).toEqual({ staging: 0, snapshots: 0 });
  expect(await sweep.sweep(now + 31 * DAY_MS)).toEqual({ staging: 0, snapshots: 0 });
  expect(await readFile(join(stateDir(), CACHE_CLOCK_FILE), "utf8")).toBe(ahead);
  expect(await sweep.sweep(now + 41 * DAY_MS)).toEqual({ staging: 1, snapshots: 0 });
});
