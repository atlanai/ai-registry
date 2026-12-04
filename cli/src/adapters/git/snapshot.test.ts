import { mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { snapshot, sweepSnapshots } from "./snapshot.ts";
import { parseSource } from "./url.ts";

test("keeps the newest two checkouts of a repository", async ({ tmp, git }) => {
  const work = join(tmp, "work");
  await git.init(work);
  const cache = join(tmp, "cache");
  const spec = parseSource(pathToFileURL(work).href);
  const taken: string[] = [];
  for (const round of [1, 2, 3]) {
    await writeFile(join(work, "note.md"), `round ${round}\n`);
    const commit = await git.commit(work, `round ${round}`);
    const placed = await snapshot(() => cache, spec, undefined, commit, { timeoutMs: 60_000 });
    taken.push(placed.root);
  }
  const kept = await readdir(dirname(taken[2] as string));
  expect(kept.sort()).toEqual(
    taken
      .slice(1)
      .map((root) => basename(root))
      .sort(),
  );
});

test("refuses a checkout that is not at the commit it was asked for", async ({ tmp, git }) => {
  const work = join(tmp, "work");
  await git.init(work);
  await writeFile(join(work, "note.md"), "one\n");
  await git.commit(work, "one");
  const spec = parseSource(pathToFileURL(work).href);
  const asked = "main";
  await expect(
    snapshot(() => join(tmp, "cache"), spec, undefined, asked, { timeoutMs: 60_000 }),
  ).rejects.toThrow(/not the commit/);
  expect(await readdir(tmp)).not.toContain("cache");
});

const DAY_MS = 86_400_000;

async function aged(path: string, days: number): Promise<void> {
  const at = new Date(Date.now() - days * DAY_MS);
  await utimes(path, at, at);
}

test("marks a cached checkout used each time a run reads it", async ({ tmp, git }) => {
  const work = join(tmp, "work");
  await git.init(work);
  await writeFile(join(work, "note.md"), "one\n");
  const commit = await git.commit(work, "one");
  const cache = join(tmp, "cache");
  const spec = parseSource(pathToFileURL(work).href);
  const first = await snapshot(() => cache, spec, undefined, commit, { timeoutMs: 60_000 });
  await aged(first.root, 40);
  const again = await snapshot(() => cache, spec, undefined, commit, { timeoutMs: 60_000 });
  expect(again).toMatchObject({ root: first.root, cached: true });
  expect((await stat(again.root)).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
});

test("sweeps checkouts no run read in a month, and nothing else", async ({ tmp }) => {
  const cache = join(tmp, "cache");
  const checkout = (...segments: string[]) => join(cache, ...segments);
  const old = checkout("github.com", "acme", "gone", "a".repeat(40));
  const fresh = checkout("github.com", "acme", "used", "b".repeat(40));
  const notCheckout = checkout("github.com", "acme", "other", "c".repeat(40));
  const history = checkout("history", "d".repeat(40));
  for (const dir of [old, fresh, history]) await mkdir(join(dir, ".git"), { recursive: true });
  await mkdir(notCheckout, { recursive: true });
  for (const dir of [old, notCheckout, history]) await aged(dir, 40);

  const now = Date.now();
  const removed = await sweepSnapshots(
    cache,
    { unused: now - 30 * DAY_MS, abandoned: now - DAY_MS },
    join(tmp, "stages"),
  );

  expect(removed).toBe(1);
  expect(await readdir(dirname(old))).toEqual([]);
  for (const dir of [fresh, notCheckout, history])
    expect((await stat(dir)).isDirectory()).toBe(true);
});

test("clears what a removal cut short left, under a name no run reads as a commit", async ({
  tmp,
}) => {
  const cache = join(tmp, "cache");
  const leftover = join(cache, "github.com", "acme", "gone", `.discard-${"a".repeat(40)}-x`);
  await mkdir(join(leftover, "artifacts"), { recursive: true });
  const now = Date.now();
  const cutoffs = { unused: now - 30 * DAY_MS, abandoned: now - DAY_MS };
  expect(await sweepSnapshots(cache, cutoffs, join(tmp, "stages"))).toBe(1);
  expect(await readdir(dirname(leftover))).toEqual([]);
});

test("keeps the checkout before the newest, whatever tombstone a crash left beside it", async ({
  tmp,
  git,
}) => {
  const work = join(tmp, "work");
  await git.init(work);
  const cache = join(tmp, "cache");
  const spec = parseSource(pathToFileURL(work).href);
  const taken: string[] = [];
  for (const round of [1, 2, 3]) {
    if (round === 3) {
      // Fresher than any checkout, so a prune ranking it would discard round 2's.
      await mkdir(join(dirname(taken[0] as string), `.discard-${"f".repeat(40)}-x`, "repo"), {
        recursive: true,
      });
    }
    await writeFile(join(work, "note.md"), `round ${round}\n`);
    const commit = await git.commit(work, `round ${round}`);
    taken.push((await snapshot(() => cache, spec, undefined, commit, { timeoutMs: 60_000 })).root);
  }
  expect((await readdir(dirname(taken[2] as string))).sort()).toEqual(
    taken
      .slice(1)
      .map((root) => basename(root))
      .sort(),
  );
});
