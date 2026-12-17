import { stat } from "node:fs/promises";
import type { Job, RegistryConfig } from "#core/config/model.ts";
import { configPath, readConfig } from "#core/config/repository.ts";
import { steadyStepKinds } from "#core/host/load.ts";
import { nullLogger } from "#core/log/logger.ts";
import type { Logger } from "#core/log/model.ts";
import { ACTIVE_RUN_STATES, isActive, type RunTrigger } from "#core/run/model.ts";
import { MAX_PAGE_SIZE, type RunStore } from "#core/run/store.ts";
import {
  dueAt,
  isFailing,
  QUIET_LOOKBACK,
  retryBackoff,
  type SchedulingStore,
  watchDueAt,
  withScheduling,
} from "./failure.ts";
import type { SyncRunner } from "./runner.ts";
import { JobWatcher, type JobWatcherOptions, MAX_WAIT_MS } from "./watcher.ts";

const TICK_MS = 1_000;

/**
 * How many scheduled runs go at once. Jobs exist per kind and per account, so a
 * person in several organisations has dozens, and every run shares this process's
 * one thread with the RPC server: started all together they left the daemon unable
 * to answer, with runs that take seconds taking minutes and reads timing out. A run
 * a person started (`manual`) does not count, and is never held back.
 */
const MAX_SCHEDULED_RUNS = 4;

/** A start that throws writes no run row, so its backoff has to live here. */
interface Deferral {
  attempts: number;
  nextAttemptAtMs: number;
}

export class JobScheduler {
  #timer: ReturnType<typeof setInterval> | undefined;
  #ticking = false;
  #holds = 0;
  readonly #deferred = new Map<string, Deferral>();
  readonly #runs: RunStore & SchedulingStore;
  readonly #runner: SyncRunner;
  readonly #log: Logger;
  readonly #steadyKinds: () => Promise<ReadonlySet<string>>;
  readonly #watcher: JobWatcher;
  /** First and last change since the job last ran, on the monotonic clock. */
  readonly #changed = new Map<string, { first: number; last: number }>();
  /** Watched runs whose change came right after the job's previous run ended. */
  readonly #selfStarted = new Map<string, string[]>();
  /** When each job's latest run began, as near as this process knows, on the same clock. */
  readonly #began = new Map<string, { runId: string | undefined; at: number }>();
  #config: { stamp: string; value: RegistryConfig } | undefined;

  constructor(
    runs: RunStore & SchedulingStore,
    runner: SyncRunner,
    log: Logger = nullLogger(),
    steadyKinds: () => Promise<ReadonlySet<string>> = steadyStepKinds,
    watch: JobWatcherOptions = {},
  ) {
    this.#runs = runs;
    this.#runner = runner;
    this.#log = log;
    this.#steadyKinds = steadyKinds;
    this.#watcher = new JobWatcher((jobId, atMs) => this.watched(jobId, atMs), { log, ...watch });
  }

  watched(jobId: string, changedAt = performance.now()): void {
    const pending = this.#changed.get(jobId);
    this.#changed.set(jobId, {
      first: Math.min(changedAt, pending?.first ?? Infinity),
      last: Math.max(changedAt, pending?.last ?? -Infinity),
    });
  }

  start(): void {
    if (this.#timer !== undefined) return;
    void this.tick();
    this.#timer = setInterval(() => void this.tick(), TICK_MS);
  }

  /** Starts no scheduled run until the returned function is called; changes seen meanwhile wait. */
  hold(): () => void {
    this.#holds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#holds -= 1;
    };
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#watcher.stop();
    this.#changed.clear();
    this.#began.clear();
    this.#selfStarted.clear();
  }

  async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      const { config, changed } = await this.#readConfig();
      // Bookkeeping, so it runs whether or not the scheduler may start anything.
      if (changed) {
        this.#forgetGone(new Set(config.jobs.map(({ id }) => id)));
        void this.#watcher.sync(config);
      }
      void this.#watcher.check();
      for (const id of this.#changed.keys()) {
        const job = config.jobs.find((entry) => entry.id === id);
        if (config.paused || job?.schedule.enabled !== true) this.#changed.delete(id);
      }
      if (config.paused || this.#holds > 0) return;
      if (this.#scheduledRunsGoing() >= MAX_SCHEDULED_RUNS) return;
      const steady = await this.#steadyKinds();
      const now = Date.now();
      // Longest-waiting first, so the cap never starves the jobs late in the file.
      // The sort is stable: jobs due at the same moment keep their order.
      const due = config.jobs
        .filter((job) => job.schedule.enabled)
        .flatMap((job) => {
          const found = this.#dueSince(job, steady, now);
          return found === undefined ? [] : [{ job, ...found }];
        })
        .sort((left, right) => left.at - right.at);
      for (const { job, trigger, selfStarted } of due) {
        // Resuming leaves every held-back job overdue, so a started run ends the tick;
        // a failed start does not, or one broken job spends it.
        if (await this.#start(job.id, trigger, now, selfStarted === true)) break;
      }
    } catch (error) {
      this.#log.error("scheduler tick failed", { error });
    } finally {
      this.#ticking = false;
    }
  }

  #forgetGone(live: ReadonlySet<string>): void {
    this.#runs.forgetJobs(live);
    for (const known of [this.#deferred, this.#began, this.#selfStarted]) {
      for (const id of known.keys()) if (!live.has(id)) known.delete(id);
    }
  }

  async #readConfig(): Promise<{ config: RegistryConfig; changed: boolean }> {
    const stamp = await stat(configPath()).then(
      (info) => `${info.mtimeMs}:${info.size}:${info.ino}`,
      () => "absent",
    );
    if (this.#config?.stamp === stamp) return { config: this.#config.value, changed: false };
    const value = await readConfig();
    this.#config = { stamp, value };
    return { config: value, changed: true };
  }

  /** Scheduled runs in flight. A run a person started is never counted. */
  #scheduledRunsGoing(): number {
    return ACTIVE_RUN_STATES.flatMap((state) =>
      this.#runs.list({ state, limit: MAX_PAGE_SIZE }),
    ).filter((run) => run.trigger !== "manual").length;
  }

  /** When `job` fell due, or undefined while it backs off, runs, or is not due yet. */
  #dueSince(
    job: Job,
    steady: ReadonlySet<string>,
    now: number,
  ): { at: number; trigger: RunTrigger; selfStarted?: boolean } | undefined {
    if ((this.#deferred.get(job.id)?.nextAttemptAtMs ?? 0) > now) return undefined;
    const recent = withScheduling(
      this.#runs,
      this.#runs.list({ jobId: job.id, limit: QUIET_LOOKBACK }),
    );
    const latest = recent.at(0);
    if (latest !== undefined && this.#began.get(job.id)?.runId !== latest.id) {
      // From its own record, since a full cap can keep this from seeing it for a while.
      const age = Math.max(0, Date.now() - (latest.startedAtMs ?? latest.requestedAtMs));
      this.#began.set(job.id, { runId: latest.id, at: performance.now() - age });
    }
    const changed = this.#changed.get(job.id);
    // A run that began after the change reads it; only a later change needs another run.
    if (changed !== undefined && (this.#began.get(job.id)?.at ?? -Infinity) >= changed.last) {
      this.#changed.delete(job.id);
    }
    if (latest !== undefined && isActive(latest.state)) return undefined;
    const keepsInterval = job.steps.some((step) => steady.has(step.kind));
    const at = dueAt(job, recent, keepsInterval, now);
    if (at <= now) return { at, trigger: latest === undefined ? "startup" : "schedule" };
    const pending = this.#changed.get(job.id);
    if (pending === undefined || isFailing(recent)) return undefined;
    const ids = this.#selfStarted.get(job.id) ?? [];
    if (watchDueAt(recent, (run) => ids.includes(run.id), now) > now) return undefined;
    // A change that came before, or within the settle bound after, the last run ended looks
    // like that run's own writes; a later one is a person's.
    const ended = latest?.finishedAtMs;
    const endedAt = ended === undefined ? -Infinity : performance.now() - Math.max(0, now - ended);
    // Just due, so jobs overdue on their schedule still go first.
    return { at: now, trigger: "watch", selfStarted: pending.first <= endedAt + MAX_WAIT_MS };
  }

  async #start(
    jobId: string,
    trigger: RunTrigger,
    now: number,
    selfStarted = false,
  ): Promise<boolean> {
    try {
      const beginning = performance.now();
      const run = await this.#runner.start(jobId, "sync", trigger);
      this.#deferred.delete(jobId);
      this.#began.set(jobId, { runId: run.id, at: beginning });
      if ((this.#changed.get(jobId)?.last ?? Infinity) <= beginning) this.#changed.delete(jobId);
      if (selfStarted) {
        const ids = [run.id, ...(this.#selfStarted.get(jobId) ?? [])].slice(0, QUIET_LOOKBACK);
        this.#selfStarted.set(jobId, ids);
      }
      return true;
    } catch (error) {
      // No run row is written for a start that throws, so this is the only record of why.
      this.#log.warn("job could not be started", {
        jobId,
        mode: "sync",
        attempts: (this.#deferred.get(jobId)?.attempts ?? 0) + 1,
        error,
      });
      this.#defer(jobId, now);
      return false;
    }
  }

  #defer(jobId: string, now: number): void {
    const attempts = (this.#deferred.get(jobId)?.attempts ?? 0) + 1;
    this.#deferred.set(jobId, { attempts, nextAttemptAtMs: now + retryBackoff(attempts) });
  }
}
