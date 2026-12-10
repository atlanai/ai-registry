import { type FSWatcher, watch } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Fields } from "#adapter/fields.ts";
import { expandSteps } from "#core/config/jobs.ts";
import { type Account, isScopeStep, type Job, type RegistryConfig } from "#core/config/model.ts";
import { canonicalAsync } from "#core/fs/realpath.ts";
import type { StepContribution } from "#core/host/extend.ts";
import { nullLogger } from "#core/log/logger.ts";
import type { Logger } from "#core/log/model.ts";
import {
  cacheDir,
  registryDir,
  roots,
  SCOPE_DIR,
  toolHome,
  userScopeDir,
} from "#core/store/paths.ts";
import { workOf } from "#engine/sync/work.ts";
import { stepHandler } from "./runner.ts";

/** A save is often several writes, so a run waits for the folder to go quiet. */
export const QUIET_MS = 3_000;
/** A folder that never goes quiet still syncs this soon after its first change. */
export const MAX_WAIT_MS = 30_000;
/** Node's macOS watcher replays recent history as it starts; a re-arm reports a change itself. */
export const SETTLE_MS = 500;
/** A failed watch is retried on this backoff; the schedule keeps the job running meanwhile. */
const RETRY_FLOOR_MS = 60_000;
const RETRY_CEILING_MS = 30 * 60_000;
const RECHECK_MS = 100;
/** Symlinked folders are rescanned this often even without an event, as a re-point reports none. */
export const LINK_RESCAN_MS = 60_000;
/** A watch can go silent after sleep or a remount without any error, so each is renewed. */
export const REARM_MS = 20 * 60_000;

const NOISE = [/^\.DS_Store$/, /^Thumbs\.db$/i, /^\.#/, /~$/, /\.sw[a-px]$/, /^4913$/, /\.tmp$/i];

type Handle = Pick<FSWatcher, "close" | "on">;

type Changed = (filename: string | null, event?: string) => void;

export type WatchFolder = (path: string, recursive: boolean, changed: Changed) => Handle;

const watchFolder: WatchFolder = (path, recursive, changed) =>
  watch(path, { recursive, persistent: false }, (event, filename) => changed(filename, event));

/** Never a skill's content, and often large enough to spend the system's watch budget. */
const UNWATCHED = new Set([".git", "node_modules"]);
/** Bounds the per-folder watches one watched tree can take. */
const MAX_TREE_FOLDERS = 2_000;

/**
 * One non-recursive watch per folder, for Linux: there recursive fs.watch can throw from its own
 * callback, out of reach of any 'error' listener, and may take a watch for every file.
 */
class Tree {
  readonly #root: string;
  readonly #watch: WatchFolder;
  readonly #changed: (filename: string | null) => void;
  readonly #failed: (error: unknown) => void;
  readonly #warn: Warn;
  readonly #folders = new Map<string, Handle>();
  #walk: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  /** Watches the root at once, so a failure there throws to the caller. */
  constructor(
    root: string,
    watch: WatchFolder,
    changed: (filename: string | null) => void,
    failed: (error: unknown) => void,
    warn: Warn,
  ) {
    this.#root = root;
    this.#watch = watch;
    this.#changed = changed;
    this.#failed = failed;
    this.#warn = warn;
    this.#add(root);
    void this.#rewalk();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#walk);
    for (const handle of this.#folders.values()) handle.close();
    this.#folders.clear();
  }

  #add(folder: string): void {
    const handle = this.#watch(folder, false, (filename, event) => {
      this.#changed(filename === null ? null : relative(this.#root, join(folder, filename)));
      // Only an entry added, removed or renamed can change which folders there are.
      if (event !== "change") this.#later();
    });
    handle.on("error", (error: unknown) => {
      if (folder === this.#root) return this.#failed(error);
      handle.close();
      this.#folders.delete(folder);
      this.#later();
    });
    this.#folders.set(folder, handle);
  }

  #later(): void {
    if (this.#walk !== undefined || this.#closed) return;
    this.#walk = setTimeout(() => {
      this.#walk = undefined;
      void this.#rewalk();
    }, RECHECK_MS);
    this.#walk.unref?.();
  }

  async #rewalk(): Promise<void> {
    const found = new Set([this.#root]);
    const queue = [this.#root];
    while (queue.length > 0 && found.size < MAX_TREE_FOLDERS) {
      const folder = queue.shift() as string;
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || UNWATCHED.has(entry.name)) continue;
        found.add(join(folder, entry.name));
        queue.push(join(folder, entry.name));
      }
    }
    if (this.#closed) return;
    if (queue.length > 0) {
      this.#warn(`tree\0${this.#root}`, "too many folders to watch them all", {
        folder: this.#root,
        watched: found.size,
      });
    }
    for (const [folder, handle] of this.#folders) {
      if (found.has(folder)) continue;
      handle.close();
      this.#folders.delete(folder);
    }
    for (const folder of found) {
      if (this.#folders.has(folder)) continue;
      try {
        this.#add(folder);
      } catch (error) {
        // An unreadable folder is left out; the rest of the tree still reports.
        this.#warn(`tree\0${folder}`, "folder could not be watched", { folder, error });
      }
    }
  }
}

function isNoise(filename: string): boolean {
  const parts = filename.split(/[\\/]/);
  const leaf = parts.at(-1) ?? "";
  return parts.includes(".git") || NOISE.some((pattern) => pattern.test(leaf));
}

type Warn = (key: string, message: string, fields: Fields) => void;

/**
 * The copies a job installed, while it publishes their edits, and the absolute folders its
 * adapter steps name; anything else is dropped with a warning.
 */
export async function watchedFolders(
  job: Job,
  account: Account,
  warn: Warn,
  handlerOf: (kind: string) => Promise<StepContribution | undefined> = (kind) =>
    stepHandler(kind, account, workOf(job)),
): Promise<string[]> {
  const folders = new Set(installedCopies(job, account));
  for (const step of expandSteps(job.steps)) {
    if (isScopeStep(step)) continue;
    try {
      for (const folder of (await handlerOf(step.kind))?.watch?.(step, account) ?? []) {
        if (typeof folder === "string" && isAbsolute(folder)) {
          folders.add(resolve(folder));
          continue;
        }
        warn(`${job.id}\0${step.kind}\0${String(folder)}`, "watched folder is not absolute", {
          jobId: job.id,
          kind: step.kind,
          folder: String(folder),
        });
      }
    } catch (error) {
      warn(`${job.id}\0${step.kind}`, "step could not name its watched folders", {
        jobId: job.id,
        kind: step.kind,
        error,
      });
    }
  }
  return [...folders].sort();
}

/** Target folders link into the scope's copies, so an edit made through any of them lands here. */
function installedCopies(job: Job, account: Account): string[] {
  const work = workOf(job);
  if (work.policy.publish !== "on") return [];
  return [registryDir(roots(work.scope, work.root), account.registry)];
}

interface Located {
  at?: string;
  real?: string;
  /** Changes when the folder is replaced, re-pointed or appears, which a watch may not report. */
  identity: string;
}

/** Birth time as well as inode: ext4 hands a folder deleted and made again the same inode. */
async function identityOf(path: string): Promise<string> {
  const info = await stat(path).catch(() => undefined);
  return `${path}:${info?.ino ?? 0}:${info?.birthtimeMs ?? 0}`;
}

async function locate(path: string): Promise<Located> {
  for (let at = path; ; at = dirname(at)) {
    if ((await stat(at).catch(() => undefined))?.isDirectory() === true) {
      if (at !== path) return { at, identity: `waiting:${at}` };
      const real = await realpath(path).catch(() => path);
      return { at, real, identity: await identityOf(real) };
    }
    if (dirname(at) === at) return { identity: "absent" };
  }
}

const isWaiting = (identity: string) => identity.startsWith("waiting:") || identity === "absent";

interface Linked {
  path: string;
  identity: string;
}

function isInside(parent: string, path: string): boolean {
  const way = relative(parent, path);
  return way === "" || (!way.startsWith("..") && !isAbsolute(way));
}

/** aireg's own store and cache: its writes there are installs, not edits. */
async function ownFolders(): Promise<string[]> {
  return Promise.all([userScopeDir(), toolHome(), cacheDir()].map(canonicalAsync));
}

function inProjectStore(path: string): boolean {
  const parts = path.split(/[\\/]/);
  return parts.some((part, at) => part === SCOPE_DIR && parts[at + 1] === "artifacts");
}

async function linkedFolders(path: string, own: readonly string[]): Promise<Linked[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  const targets = await Promise.all(
    entries
      .filter((entry) => entry.isSymbolicLink())
      .map(async (entry) => {
        const target = await realpath(join(path, entry.name)).catch(() => undefined);
        if (target === undefined) return undefined;
        const isFolder = (await stat(target).catch(() => undefined))?.isDirectory() === true;
        const skipped =
          isInside(path, target) ||
          own.some((folder) => isInside(folder, target)) ||
          inProjectStore(target);
        return isFolder && !skipped ? target : undefined;
      }),
  );
  const unique = [...new Set(targets.filter((target) => target !== undefined))].sort();
  return Promise.all(
    unique.map(async (target) => ({ path: target, identity: await identityOf(target) })),
  );
}

const linksKey = (links: readonly Linked[]) => links.map(({ identity }) => identity).join("\0");

interface FolderHooks {
  watch: WatchFolder;
  /** Whether one fs.watch may cover a whole tree. */
  recursive: boolean;
  changed: () => void;
  /** aireg's own folders, read once per config change rather than per tick. */
  own: () => readonly string[];
  log: Logger;
  warn: Warn;
}

class Folder {
  readonly jobs = new Set<string>();
  readonly #path: string;
  readonly #hooks: FolderHooks;
  #handles: Pick<Handle, "close">[] = [];
  #identity: string | undefined;
  #links = "";
  #armedAtMs = 0;
  #linksAtMs = 0;
  /** A top-level event may have added or re-pointed a symlinked folder. */
  #linksStale = false;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #recheck: ReturnType<typeof setTimeout> | undefined;
  #recheckForce = false;
  #failures = 0;
  #verifying = false;
  /** A verify asked for while one ran: at most one more follows, forced if any ask was. */
  #queued: { force: boolean } | undefined;
  /** Bumped by every arm and close, so an arm that awaited past a newer one gives up. */
  #generation = 0;

  constructor(path: string, hooks: FolderHooks) {
    this.#path = path;
    this.#hooks = hooks;
  }

  async arm(report = false): Promise<void> {
    const generation = this.#reset();
    const found = await locate(this.#path);
    const links =
      found.real === undefined ? [] : await linkedFolders(found.real, this.#hooks.own());
    if (generation !== this.#generation) return;
    const { at, real } = found;
    try {
      if (real !== undefined) {
        const armedAt = performance.now();
        const counts = (filename: string | null) =>
          performance.now() - armedAt >= SETTLE_MS && (filename === null || !isNoise(filename));
        this.#openTree(real, (filename) => {
          if (counts(filename)) this.#inside(filename, basename(real));
        });
        // fs.watch does not descend into a symlinked folder, so each is watched where it points.
        for (const link of links) this.#openLink(link.path, counts);
      } else if (at !== undefined) {
        // Not recursive: the parent may be a home folder, and only the next step down matters.
        this.#open(at, false, () => this.#later(false));
      }
    } catch (error) {
      this.#failed(error, found.identity);
      return;
    }
    this.#identity = found.identity;
    this.#links = linksKey(links);
    this.#armedAtMs = performance.now();
    this.#linksAtMs = this.#armedAtMs;
    if (report) this.#hooks.changed();
  }

  /** Cheap enough for every tick: catches a replaced folder or link that no watch reported. */
  check(): Promise<void> {
    return this.#verify(false);
  }

  close(): void {
    this.#reset();
    clearTimeout(this.#recheck);
    this.#recheck = undefined;
  }

  #reset(): number {
    clearTimeout(this.#retry);
    this.#retry = undefined;
    for (const handle of this.#handles) handle.close();
    this.#handles = [];
    this.#identity = undefined;
    this.#links = "";
    this.#generation += 1;
    return this.#generation;
  }

  async #verify(force: boolean): Promise<void> {
    if (this.#verifying) {
      this.#queued = { force: force || this.#queued?.force === true };
      return;
    }
    const armed = this.#identity;
    // A failed watch is in its retry, which arms it again.
    if (armed === undefined) return;
    this.#verifying = true;
    const generation = this.#generation;
    try {
      const found = await locate(this.#path);
      const links = await this.#linksNow(found.real, force);
      if (generation !== this.#generation) return;
      if (force || found.identity !== armed || (links !== undefined && links !== this.#links)) {
        await this.arm(force || !(isWaiting(found.identity) && isWaiting(armed)));
      } else if (performance.now() - this.#armedAtMs >= REARM_MS) {
        await this.arm();
      } else if (performance.now() - this.#armedAtMs >= RETRY_FLOOR_MS) {
        this.#failures = 0;
      }
    } finally {
      this.#verifying = false;
      const queued = this.#queued;
      this.#queued = undefined;
      if (queued !== undefined) void this.#verify(queued.force);
    }
  }

  /** Undefined when the links are not due a rescan, which is most ticks. */
  async #linksNow(real: string | undefined, force: boolean): Promise<string | undefined> {
    const due = force || this.#linksStale || performance.now() - this.#linksAtMs >= LINK_RESCAN_MS;
    if (!due) return undefined;
    this.#linksStale = false;
    this.#linksAtMs = performance.now();
    return real === undefined ? "" : linksKey(await linkedFolders(real, this.#hooks.own()));
  }

  #later(force: boolean): void {
    this.#recheckForce ||= force;
    this.#linksStale = true;
    if (this.#recheck !== undefined) return;
    this.#recheck = setTimeout(() => {
      const forced = this.#recheckForce;
      this.#recheck = undefined;
      this.#recheckForce = false;
      void this.#verify(forced);
    }, RECHECK_MS);
    this.#recheck.unref?.();
  }

  #openTree(path: string, changed: (filename: string | null) => void): void {
    if (this.#hooks.recursive) {
      this.#open(path, true, changed);
      return;
    }
    const failed = (error: unknown) => this.#failed(error, this.#identity);
    this.#handles.push(new Tree(path, this.#hooks.watch, changed, failed, this.#hooks.warn));
  }

  #open(path: string, recursive: boolean, changed: (filename: string | null) => void): void {
    const handle = this.#hooks.watch(path, recursive, changed);
    handle.on("error", (error: unknown) => this.#failed(error, this.#identity));
    this.#handles.push(handle);
  }

  /** A link that cannot be watched is left out alone; the folder itself keeps its watch. */
  #openLink(link: string, counts: (filename: string | null) => boolean): void {
    const skip = (handle: Pick<Handle, "close"> | undefined, error: unknown) => {
      handle?.close();
      this.#handles = this.#handles.filter((each) => each !== handle);
      this.#hooks.warn(`link\0${link}`, "symlinked folder could not be watched", {
        folder: this.#path,
        link,
        error,
      });
    };
    const changed = (filename: string | null) => {
      if (!counts(filename)) return;
      this.#failures = 0;
      this.#hooks.changed();
    };
    try {
      if (this.#hooks.recursive) {
        const handle = this.#hooks.watch(link, true, changed);
        handle.on("error", (error: unknown) => skip(handle, error));
        this.#handles.push(handle);
        return;
      }
      const tree: Tree = new Tree(
        link,
        this.#hooks.watch,
        changed,
        (error) => skip(tree, error),
        this.#hooks.warn,
      );
      this.#handles.push(tree);
    } catch (error) {
      skip(undefined, error);
    }
  }

  #inside(filename: string | null, name: string): void {
    this.#failures = 0;
    this.#hooks.changed();
    // An event naming the folder itself may be its deletion, whatever is there by now.
    if (filename === "" || filename === name) this.#later(true);
    // A new or removed entry at the top may be a symlinked folder to follow or drop.
    else if (filename === null || !/[\\/]/.test(filename)) this.#later(false);
  }

  #failed(error: unknown, armed: string | undefined): void {
    const generation = this.#reset();
    void locate(this.#path).then((found) => {
      if (generation !== this.#generation) return;
      // Gone or replaced, as Windows reports a deleted folder: watch what is there now.
      if (armed !== undefined && found.identity !== armed) return this.arm(true);
      this.#failures += 1;
      const retryInMs = Math.min(RETRY_CEILING_MS, RETRY_FLOOR_MS * 2 ** (this.#failures - 1));
      this.#hooks.log.warn("folder watch failed; its jobs keep their schedule", {
        folder: this.#path,
        attempts: this.#failures,
        retryInMs,
        error,
      });
      this.#retry = setTimeout(() => {
        if (generation === this.#generation) void this.arm(true);
      }, retryInMs);
      this.#retry.unref?.();
    });
  }
}

interface Burst {
  firstAtMs: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface JobWatcherOptions {
  log?: Logger;
  watch?: WatchFolder;
  /** Off on Linux, where a recursive fs.watch can crash the process. */
  recursive?: boolean;
  folders?: (job: Job, account: Account, warn: Warn) => Promise<readonly string[]>;
}

/** Reports settled changes; the scheduler decides when the run starts. */
export class JobWatcher {
  readonly #changed: (jobId: string, changedAt: number) => void;
  readonly #log: Logger;
  readonly #watch: WatchFolder;
  readonly #recursive: boolean;
  readonly #foldersOf: NonNullable<JobWatcherOptions["folders"]>;
  readonly #folders = new Map<string, Folder>();
  readonly #jobs = new Map<string, readonly string[]>();
  readonly #bursts = new Map<string, Burst>();
  readonly #warned = new Set<string>();
  #own: readonly string[] = [];
  #applying: Promise<void> = Promise.resolve();
  #stopped = false;

  constructor(
    changed: (jobId: string, changedAt: number) => void,
    {
      log = nullLogger(),
      watch = watchFolder,
      recursive = process.platform !== "linux",
      folders = watchedFolders,
    }: JobWatcherOptions = {},
  ) {
    this.#changed = changed;
    this.#log = log;
    this.#watch = watch;
    this.#recursive = recursive;
    this.#foldersOf = folders;
  }

  /** Called on every config change; in turn, since reading a job's folders loads adapters. */
  sync(config: RegistryConfig): Promise<void> {
    this.#applying = this.#applying
      .then(() => this.#apply(config))
      .catch((error: unknown) => this.#log.warn("folder watches could not be updated", { error }));
    return this.#applying;
  }

  async check(): Promise<void> {
    await Promise.all([...this.#folders.values()].map((folder) => folder.check()));
  }

  stop(): void {
    this.#stopped = true;
    for (const jobId of [...this.#jobs.keys()]) this.#release(jobId);
  }

  #warn: Warn = (key, message, fields) => {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    this.#log.warn(message, fields);
  };

  async #apply(config: RegistryConfig): Promise<void> {
    this.#own = await ownFolders();
    const wanted = new Map<string, readonly string[]>();
    for (const job of config.paused ? [] : config.jobs) {
      const account = config.accounts.find(({ id }) => id === job.account);
      if (!job.schedule.enabled || account === undefined) continue;
      const folders = await this.#foldersOf(job, account, this.#warn);
      if (folders.length > 0) wanted.set(job.id, folders);
    }
    if (this.#stopped) return;
    for (const [jobId, folders] of this.#jobs) {
      if (wanted.get(jobId)?.join("\0") !== folders.join("\0")) this.#release(jobId);
    }
    const arming: Promise<void>[] = [];
    for (const [jobId, folders] of wanted) {
      if (this.#jobs.has(jobId)) continue;
      this.#jobs.set(jobId, folders);
      for (const path of folders) {
        let folder = this.#folders.get(path);
        if (folder === undefined) {
          folder = new Folder(path, {
            watch: this.#watch,
            recursive: this.#recursive,
            log: this.#log,
            warn: this.#warn,
            own: () => this.#own,
            changed: () => this.#settle(path),
          });
          this.#folders.set(path, folder);
          arming.push(folder.arm());
        }
        folder.jobs.add(jobId);
      }
    }
    await Promise.all(arming);
  }

  #release(jobId: string): void {
    for (const path of this.#jobs.get(jobId) ?? []) {
      const folder = this.#folders.get(path);
      folder?.jobs.delete(jobId);
      if (folder?.jobs.size === 0) {
        folder.close();
        this.#folders.delete(path);
      }
    }
    this.#jobs.delete(jobId);
    clearTimeout(this.#bursts.get(jobId)?.timer);
    this.#bursts.delete(jobId);
  }

  #settle(path: string): void {
    for (const jobId of this.#folders.get(path)?.jobs ?? []) this.#settleJob(jobId);
  }

  #settleJob(jobId: string): void {
    const now = performance.now();
    const burst = this.#bursts.get(jobId);
    const firstAtMs = burst?.firstAtMs ?? now;
    clearTimeout(burst?.timer);
    const wait = Math.min(QUIET_MS, Math.max(0, firstAtMs + MAX_WAIT_MS - now));
    const timer = setTimeout(() => {
      this.#bursts.delete(jobId);
      // The last change, so a run that started after it is known to have read it.
      if (!this.#stopped && this.#jobs.has(jobId)) this.#changed(jobId, now);
    }, wait);
    timer.unref?.();
    this.#bursts.set(jobId, { firstAtMs, timer });
  }
}
