import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ID as GIT_ID, sweepSnapshots } from "#adapters/git/api.ts";
import { PRIVATE_DIR } from "#core/fs/mode.ts";
import type { Logger } from "#core/log/model.ts";
import { CACHE_SWEPT_FILE } from "#core/product.ts";
import { adapterCacheDir, stateDir } from "#core/store/paths.ts";
import { cutoffs, installing, sweepStaging } from "#core/store/sweep.ts";

const HOUR_MS = 60 * 60 * 1000;

/** What a month of disuse leaves accrues slowly, so a sweep a day keeps up, as Homebrew's does. */
const SWEEP_EVERY_MS = 24 * HOUR_MS;

/** Past the scheduled syncs a start sets off, and past a daemon a test starts for a moment. */
const FIRST_CHECK_MS = 60_000;

/** How many folders a sweep removed from each cache; undefined when it did not run. */
export type Swept = { staging: number; snapshots: number } | undefined;

/** Off every command's path: the daemon removes cached copies no run has used in a month. */
export class CacheSweep {
  readonly #log: Logger;
  readonly #busy: () => boolean;
  readonly #stages: string | undefined;
  #first: ReturnType<typeof setTimeout> | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #sweeping = false;

  /** `busy` is whether the daemon is running a job, which a sweep waits out. */
  constructor(log: Logger, busy: () => boolean, stages?: string) {
    this.#log = log;
    this.#busy = busy;
    this.#stages = stages;
  }

  start(): void {
    if (this.#timer !== undefined) return;
    // Checked hourly against the stamp, so a restart neither sweeps again nor waits a full day.
    this.#first = setTimeout(() => void this.sweep(), FIRST_CHECK_MS);
    this.#timer = setInterval(() => void this.sweep(), HOUR_MS);
    this.#first.unref();
    this.#timer.unref();
  }

  stop(): void {
    clearTimeout(this.#first);
    clearInterval(this.#timer);
    this.#first = undefined;
    this.#timer = undefined;
  }

  /** Best effort: it never throws, and what it skips the next one removes. */
  async sweep(now = Date.now()): Promise<Swept> {
    if (this.#sweeping || this.#busy()) return undefined;
    this.#sweeping = true;
    try {
      const stamp = join(stateDir(), CACHE_SWEPT_FILE);
      const last = (await stat(stamp).catch(() => undefined))?.mtimeMs;
      if (last !== undefined && now - last < SWEEP_EVERY_MS) return undefined;
      const at = cutoffs(now);
      // Runs mark what they use only from this version on, so the first sweep starts the clock:
      // nothing counts as unused until a whole window of marks has passed.
      const since = Number.parseInt(await readFile(stamp, "utf8").catch(() => ""), 10);
      const clockFrom = Number.isFinite(since) ? since : now;
      if (clockFrom > at.unused) at.unused = Number.NEGATIVE_INFINITY;
      // An install in progress may read what it staged or checked out at any moment.
      if (await installing(at)) return undefined;
      const swept = {
        staging: await sweepStaging(at),
        snapshots: await sweepSnapshots(adapterCacheDir(GIT_ID), at, this.#stages),
      };
      await mkdir(stateDir(), { recursive: true, mode: PRIVATE_DIR });
      await writeFile(stamp, String(clockFrom));
      await utimes(stamp, new Date(now), new Date(now));
      this.#log.info("cache swept", swept);
      return swept;
    } catch (error) {
      this.#log.warn("cache sweep failed", { error });
      return undefined;
    } finally {
      this.#sweeping = false;
    }
  }
}
