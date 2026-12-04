import { mkdir, readdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { stagedDigestsDir } from "./paths.ts";
import { cutoffs, sweepStaging } from "./sweep.ts";

// A run that reuses the copy between the sweep's check and its rename: it touches the folder.
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: vi.fn(async (from: string, to: string) => {
      await real.rename(from, to);
      if (to.includes("discard-")) await real.utimes(to, new Date(), new Date());
    }),
  };
});

test("puts back a staged copy a run reused after the sweep judged it unused", async ({ tmp }) => {
  const env = { ...process.env, AIREG_HOME: join(tmp, "aireg") };
  const digest = join(stagedDigestsDir(env), "a".repeat(64));
  await mkdir(digest, { recursive: true });
  const month = new Date(Date.now() - 40 * 86_400_000);
  await utimes(digest, month, month);

  expect(await sweepStaging(cutoffs(Date.now()), env)).toBe(0);
  expect(await readdir(stagedDigestsDir(env))).toEqual(["a".repeat(64)]);
});
