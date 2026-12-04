import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lutimes, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sanitizeName, sha256 } from "#adapter/index.ts";
import { clone, headCommit } from "./clone.ts";
import { fail } from "./errors.ts";
import type { GitLimits } from "./exec.ts";
import { SHA } from "./resolve.ts";
import type { SourceSpec } from "./url.ts";

export interface Snapshot {
  root: string;
  commit: string | undefined;
  /** False when this run had to clone. */
  cached: boolean;
}

/** Keeps a checkout from being pruned until the connection reading it lets go. */
export function holdSnapshot(root: string): () => void {
  IN_USE.set(root, (IN_USE.get(root) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (IN_USE.get(root) ?? 1) - 1;
    if (left <= 0) IN_USE.delete(root);
    else IN_USE.set(root, left);
  };
}

/** Checkouts kept per repository: the latest and the one before, which a run may still read. */
const KEPT_PER_REPOSITORY = 2;

/** Checkouts an open connection in this process still reads, which no prune removes. */
const IN_USE = new Map<string, number>();

/** Where a clone runs before it moves into the cache. */
const STAGE_PREFIX = "aireg-stage-";

/** A local registry is read where it lies, so edits a person makes there take effect. */
export async function snapshot(
  cache: () => string,
  spec: SourceSpec,
  ref: string | undefined,
  commit: string | undefined,
  limits: GitLimits,
): Promise<Snapshot> {
  if (spec.kind === "path") return { root: spec.location, commit: undefined, cached: true };

  if (commit !== undefined) {
    const cached = snapshotPath(cache(), spec, commit);
    // Marked before it is read, and a mark that fails is a miss: the sweep may have taken it.
    if (existsSync(cached) && (await used(cached))) return { root: cached, commit, cached: true };
  }

  const staging = await mkdtemp(join(tmpdir(), STAGE_PREFIX));
  const work = join(staging, "repo");
  try {
    await clone(spec, commit ?? ref, work, limits);
    const head = await headCommit(work, limits);
    // Whatever transport answered, what is pinned must be what was resolved.
    if (commit !== undefined && head !== commit.toLowerCase()) {
      throw fail(
        "invalid",
        `${spec.location} gave ${head}, not the commit ${commit} it resolved to.`,
      );
    }
    const final = snapshotPath(cache(), spec, head);

    // A concurrent run may have finished first; its copy is identical.
    if (existsSync(final) && (await used(final)))
      return { root: final, commit: head, cached: true };

    await mkdir(dirname(final), { recursive: true });
    try {
      await rename(work, final);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await cp(work, final, { recursive: true });
    }
    await pruneOlder(dirname(final), head);
    await used(final);
    return { root: final, commit: head, cached: false };
  } finally {
    // A leftover staging folder costs only disk; the snapshot or its error stands either way.
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/** The folder's mtime is when a run last read it, which is what pruning and sweeping go by. */
async function used(root: string): Promise<boolean> {
  const now = new Date();
  // Only a missing copy is a miss; another user's or a read-only one is still there to read.
  return lutimes(root, now, now).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code !== "ENOENT" && error.code !== "ENOTDIR",
  );
}

/** Keyed by commit, which for git is the content address; shared, so two aliases clone once. */
function snapshotPath(cache: string, spec: SourceSpec, commit: string): string {
  const segments =
    spec.host !== undefined && spec.slug !== undefined
      ? [sanitizeName(spec.host), ...spec.slug.split("/").map(sanitizeName)]
      : [`${sanitizeName(spec.alias)}-${sha256(spec.location).slice(7, 15)}`];
  return join(cache, ...segments, commit);
}

/** Every commit of a busy registry would otherwise stay checked out for good. */
async function pruneOlder(repository: string, current: string): Promise<void> {
  // Best effort throughout: what a prune misses, the next snapshot of this registry prunes.
  const commits = await readdir(repository, { withFileTypes: true }).catch(() => []);
  // A tombstone a crash left is no checkout to keep; it only takes up room.
  for (const entry of commits.filter((one) => one.name.startsWith(DISCARD_PREFIX)))
    await removeCounted(join(repository, entry.name));
  const dated = await Promise.all(
    commits
      .filter((entry) => entry.isDirectory() && SHA.test(entry.name) && entry.name !== current)
      .filter((entry) => !IN_USE.has(join(repository, entry.name)))
      .map(async (entry) => {
        const path = join(repository, entry.name);
        return { path, at: (await stat(path).catch(() => undefined))?.mtimeMs ?? 0 };
      }),
  );
  const older = dated.sort((left, right) => right.at - left.at).slice(KEPT_PER_REPOSITORY - 1);
  for (const { path } of older) await discard(path);
}

/** A host and a slug, which GitLab subgroups nest; nothing aireg writes sits deeper. */
const MAX_DEPTH = 8;

/** The bare clones `versions.ts` keeps beside the checkouts, which no sweep removes. */
export const HISTORY_DIR = "history";

/** Times in epoch milliseconds; what was last touched before one goes. */
export interface SweepCutoffs {
  /** For a checkout, which a run touches each time it reads it. */
  unused: number;
  /** For a clone's staging folder, which only a process that died leaves behind. */
  abandoned: number;
}

/**
 * Removes checkouts under `root` no run has read since `unused`, and clone staging folders a dead
 * process left; returns how many it removed. Best effort: it never throws.
 */
export async function sweepSnapshots(
  root: string,
  cutoffs: SweepCutoffs,
  stages: string = tmpdir(),
): Promise<number> {
  return (
    (await sweepStages(stages, cutoffs.abandoned)) + (await sweepCheckouts(root, cutoffs.unused, 0))
  );
}

async function sweepCheckouts(dir: string, cutoff: number, depth: number): Promise<number> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    // A Dirent never follows a link, so a linked folder is neither entered nor removed.
    if (!entry.isDirectory() || (depth === 0 && entry.name === HISTORY_DIR)) continue;
    const path = join(dir, entry.name);
    // What a removal a crash interrupted left behind.
    if (entry.name.startsWith(DISCARD_PREFIX)) {
      removed += await removeCounted(path);
      continue;
    }
    if (!SHA.test(entry.name) || !existsSync(join(path, ".git"))) {
      if (depth < MAX_DEPTH) removed += await sweepCheckouts(path, cutoff, depth + 1);
      continue;
    }
    if (IN_USE.has(path) || !(await touchedBefore(path, cutoff))) continue;
    removed += await discard(path, cutoff);
  }
  return removed;
}

async function sweepStages(root: string, cutoff: number): Promise<number> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(STAGE_PREFIX)) continue;
    const path = join(root, entry.name);
    if (await touchedBefore(path, cutoff, true)) removed += await removeCounted(path);
  }
  return removed;
}

/** `own` also asks that this user made it, as a shared temp folder holds other users' too. */
async function touchedBefore(path: string, cutoff: number, own = false): Promise<boolean> {
  const found = await stat(path).catch(() => undefined);
  if (found === undefined || found.mtimeMs >= cutoff) return false;
  return !own || process.getuid === undefined || found.uid === process.getuid();
}

/** A checkout being removed, renamed so no run reads it as a cached commit. */
const DISCARD_PREFIX = ".discard-";

/**
 * Renames a checkout aside before removing it, so an interrupted removal never leaves a partial
 * checkout under its commit's name. Given `cutoff`, one a run touched since its check is put back.
 */
async function discard(path: string, cutoff?: number): Promise<number> {
  const aside = join(dirname(path), `${DISCARD_PREFIX}${basename(path)}-${randomUUID()}`);
  if (
    !(await rename(path, aside).then(
      () => true,
      () => false,
    ))
  )
    return 0;
  if (cutoff !== undefined && !(await touchedBefore(aside, cutoff))) {
    if (
      await rename(aside, path).then(
        () => true,
        () => false,
      )
    )
      return 0;
  }
  return removeCounted(aside);
}

async function removeCounted(path: string): Promise<number> {
  return rm(path, { recursive: true, force: true }).then(
    () => 1,
    () => 0,
  );
}
