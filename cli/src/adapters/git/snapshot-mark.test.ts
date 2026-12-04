import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, vi } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { clone } from "./clone.ts";
import { snapshot } from "./snapshot.ts";
import { parseSource } from "./url.ts";

const marks = vi.hoisted(() => ({ failNext: false, code: "ENOENT" }));

// The sweep taking the checkout between the check and the mark: the mark fails once.
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  return {
    ...real,
    lutimes: vi.fn(async (...args: Parameters<typeof real.lutimes>) => {
      if (marks.failNext) {
        marks.failNext = false;
        throw Object.assign(new Error("mark failed"), { code: marks.code });
      }
      return real.lutimes(...args);
    }),
  };
});
vi.mock("./clone.ts", async (actual) => {
  const real = await actual<typeof import("./clone.ts")>();
  return { ...real, clone: vi.fn(real.clone) };
});

test("clones again when a cached checkout cannot be marked used", async ({ tmp, git }) => {
  const work = join(tmp, "work");
  await git.init(work);
  await writeFile(join(work, "note.md"), "one\n");
  const commit = await git.commit(work, "one");
  const cache = join(tmp, "cache");
  const spec = parseSource(pathToFileURL(work).href);
  await snapshot(() => cache, spec, undefined, commit, { timeoutMs: 60_000 });
  vi.mocked(clone).mockClear();

  marks.failNext = true;
  await snapshot(() => cache, spec, undefined, commit, { timeoutMs: 60_000 });
  expect(clone).toHaveBeenCalledTimes(1);
});

test("reads a cached checkout it may not mark, as another user's or a read-only one", async ({
  tmp,
  git,
}) => {
  const work = join(tmp, "work");
  await git.init(work);
  await writeFile(join(work, "note.md"), "one\n");
  const commit = await git.commit(work, "one");
  const cache = join(tmp, "cache");
  const spec = parseSource(pathToFileURL(work).href);
  const first = await snapshot(() => cache, spec, undefined, commit, { timeoutMs: 60_000 });
  vi.mocked(clone).mockClear();

  marks.failNext = true;
  marks.code = "EPERM";
  const again = await snapshot(() => cache, spec, undefined, commit, { timeoutMs: 60_000 });
  expect(again).toMatchObject({ root: first.root, cached: true });
  expect(clone).not.toHaveBeenCalled();
  marks.code = "ENOENT";
});
