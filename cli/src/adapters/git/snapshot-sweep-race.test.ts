import { mkdir, readdir, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { sweepSnapshots } from "./snapshot.ts";

const DAY_MS = 86_400_000;

// A run that reads the checkout between the sweep's check and its rename: it touches the folder.
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: vi.fn(async (from: string, to: string) => {
      await real.rename(from, to);
      if (to.includes(".discard-")) await real.utimes(to, new Date(), new Date());
    }),
  };
});

test("puts back a checkout a run used after the sweep judged it unused", async ({ tmp }) => {
  const checkout = join(tmp, "cache", "github.com", "acme", "used", "b".repeat(40));
  await mkdir(join(checkout, ".git"), { recursive: true });
  const month = new Date(Date.now() - 40 * DAY_MS);
  await utimes(checkout, month, month);
  const now = Date.now();
  const cutoffs = { unused: now - 30 * DAY_MS, abandoned: now - DAY_MS };

  expect(await sweepSnapshots(join(tmp, "cache"), cutoffs, join(tmp, "stages"))).toBe(0);
  expect((await stat(join(checkout, ".git"))).isDirectory()).toBe(true);
  expect(await readdir(join(checkout, ".."))).toEqual(["b".repeat(40)]);
});
