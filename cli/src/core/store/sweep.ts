import { randomUUID } from "node:crypto";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isSha256Hex } from "#core/fs/hash.ts";
import { isMissing } from "#core/fs/path.ts";
import { STAGING_PREFIX } from "#core/product.ts";
import { journalsDir, stagedDigestsDir } from "#core/store/paths.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Times in epoch milliseconds; what was last touched before one goes. */
export interface Cutoffs {
  /** For a cached copy, which a run touches each time it uses it; one unused this long is refetched. */
  unused: number;
  /** For a temp folder or a journal: no fetch or install runs a day, so one this old was abandoned. */
  abandoned: number;
}

export function cutoffs(now: number): Cutoffs {
  return { unused: now - 30 * DAY_MS, abandoned: now - DAY_MS };
}

/**
 * Removes digest folders under `cache/.staging/sha256/` unused since `unused`, and fetch folders
 * left there before `abandoned`; returns how many it removed. Best effort: it never throws.
 */
export async function sweepStaging(
  at: Cutoffs,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const dir = stagedDigestsDir(env);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    // A Dirent never follows a link, so a linked folder is never removed through it.
    if (!entry.isDirectory()) continue;
    let cutoff: number | undefined;
    if (isSha256Hex(entry.name)) cutoff = at.unused;
    else if (entry.name.startsWith(STAGING_PREFIX)) cutoff = at.abandoned;
    const path = join(dir, entry.name);
    if (cutoff === undefined || !(await touchedBefore(path, cutoff))) continue;
    removed += await discard(path, cutoff);
  }
  return removed;
}

/**
 * Renames a copy aside before removing it, so a removal cut short leaves a fetch folder the next
 * sweep clears, never a partial copy under its digest. One a run touched since is put back.
 */
async function discard(path: string, cutoff: number): Promise<number> {
  const aside = join(dirname(path), `${STAGING_PREFIX}discard-${randomUUID()}`);
  if (
    !(await rename(path, aside).then(
      () => true,
      () => false,
    ))
  )
    return 0;
  if (
    !(await touchedBefore(aside, cutoff)) &&
    (await rename(aside, path).then(
      () => true,
      () => false,
    ))
  )
    return 0;
  return rm(aside, { recursive: true, force: true }).then(
    () => 1,
    () => 0,
  );
}

/**
 * Whether an install may be applying now: its journal is written as it applies and removed once its
 * lock is. An older journal is a crashed run, whose recovery only removes what it names. A fetch
 * during planning writes none; the touch on reuse and the check after renaming cover that.
 */
export async function installing(
  at: Cutoffs,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const dir = journalsDir(env);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    // Only a folder that is not there says no install has begun; any other failure is a maybe.
    return !isMissing(error);
  }
  for (const name of names) {
    const found = await stat(join(dir, name)).catch(() => undefined);
    if (found !== undefined && found.mtimeMs >= at.abandoned) return true;
  }
  return false;
}

async function touchedBefore(path: string, cutoff: number): Promise<boolean> {
  const found = await stat(path).catch(() => undefined);
  return found !== undefined && found.mtimeMs < cutoff;
}
