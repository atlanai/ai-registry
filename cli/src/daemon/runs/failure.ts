import { isAdapterError } from "#adapter/errors.ts";
import type { Job } from "#core/config/model.ts";
import { LeaseBusyError, LeaseError } from "#core/lease/errors.ts";
import {
  failureCode,
  isActive,
  isInterrupted,
  type RunCounts,
  RunErrorCode,
  type RunRecord,
  type TerminalRunState,
} from "#core/run/model.ts";
import { RunScopeError } from "#engine/sync/narrow.ts";

export const CANCELED = Symbol("canceled");
export const SHUTDOWN = Symbol("shutdown");
export const TIMED_OUT = Symbol("timed_out");

/** Enough history to reach the quiet ceiling, and to see a lock go round a few states. */
export const QUIET_LOOKBACK = 8;

/** What a run's `run.finished` event kept for the scheduler beyond its record. */
export interface RunScheduling {
  /** The lock as the run's own changes left it. */
  lockDigest?: string;
  /** The job does not run again on its own before this, because the server asked it to wait. */
  notBeforeMs?: number;
}

/** A run as the scheduler weighs it. */
export interface PastRun extends RunRecord, RunScheduling {}

/** The one read the scheduler needs beyond the store every step is handed. */
export interface SchedulingStore {
  scheduling(runIds: readonly string[]): ReadonlyMap<string, RunScheduling>;
}

export function withScheduling(store: SchedulingStore, runs: readonly RunRecord[]): PastRun[] {
  const kept = store.scheduling(runs.map(({ id }) => id));
  return runs.map((run) => ({ ...run, ...kept.get(run.id) }));
}

export interface RunFailure {
  state: TerminalRunState;
  errorCode: RunErrorCode;
  retryable: boolean;
  interrupted: boolean;
  /** How long the server asked to be left alone, when its refusal said. */
  retryAfterMs?: number;
}

export function classifyFailure(error: unknown, reason: unknown, changed: number): RunFailure {
  if (reason === CANCELED) {
    return {
      state: "canceled",
      errorCode: RunErrorCode.Canceled,
      retryable: false,
      interrupted: true,
    };
  }
  if (reason === SHUTDOWN) {
    return {
      state: "abandoned",
      errorCode: RunErrorCode.DaemonStopped,
      retryable: true,
      interrupted: true,
    };
  }
  if (reason === TIMED_OUT) {
    return {
      state: "timed_out",
      errorCode: RunErrorCode.TimedOut,
      retryable: true,
      interrupted: false,
    };
  }
  // An interruption, so the failure streak is left alone.
  if (error instanceof LeaseBusyError) {
    return {
      state: "canceled",
      errorCode: RunErrorCode.ScopeBusy,
      retryable: true,
      interrupted: true,
    };
  }
  // Another writer took the scope mid-run; the next run starts from what it wrote.
  if (error instanceof LeaseError && error.reason === "lease_lost") {
    return {
      state: changed > 0 ? "partial" : "failed",
      errorCode: RunErrorCode.LeaseLost,
      retryable: true,
      interrupted: false,
    };
  }
  // The caller's mistake, so retrying changes nothing.
  if (error instanceof RunScopeError) {
    return {
      state: "failed",
      errorCode: RunErrorCode.ScopeUnmatched,
      retryable: false,
      interrupted: false,
    };
  }
  const retryAfterMs = serverWait(error);
  return {
    state: changed > 0 ? "partial" : "failed",
    ...failureCode(error),
    interrupted: false,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

/** A 429 or 503 is `unavailable`; either may say, in `Retry-After`, when to come back. */
function serverWait(error: unknown): number | undefined {
  if (!isAdapterError(error) || error.failure !== "unavailable") return undefined;
  const wait: unknown = error.retryAfterMs;
  return typeof wait === "number" ? wait : undefined;
}

/** Past this a wrong clock or a bad date would stop a job for good; the server can ask again. */
const PAUSE_CEILING_MS = 60 * 60_000;
/** Up to this share more, so clients one limit turned away do not all come back at once. */
const PAUSE_JITTER = 0.2;

/** When a job the server asked to wait may run on its own again. */
export function notBefore(
  retryAfterMs: number | undefined,
  finishedAtMs: number,
  random: () => number = Math.random,
): number | undefined {
  if (retryAfterMs === undefined || !(retryAfterMs > 0)) return undefined;
  const wait = Math.min(retryAfterMs, PAUSE_CEILING_MS);
  return finishedAtMs + Math.ceil(wait * (1 + PAUSE_JITTER * random()));
}

/** Until when the server's last answer holds the job back, or 0. */
function pausedUntil(recent: readonly PastRun[]): number {
  // A canceled or abandoned run did not finish, so it says nothing new.
  const latest = recent.find((run) => run.finishedAtMs !== undefined && !isInterrupted(run.state));
  if (latest?.notBeforeMs === undefined) return 0;
  const finished = latest.finishedAtMs as number;
  // From when the run ended, so another daemon's value cannot stretch it.
  const wait = Math.min(latest.notBeforeMs - finished, PAUSE_CEILING_MS * (1 + PAUSE_JITTER));
  return finished + Math.max(0, wait);
}

const QUIET_CEILING_MS = 30 * 60_000;
const RETRY_FLOOR_MS = 60_000;
const RETRY_CEILING_MS = 30 * 60_000;

export function retryBackoff(failures: number): number {
  return Math.min(RETRY_CEILING_MS, RETRY_FLOOR_MS * 2 ** (failures - 1));
}

/** From the run history (newest first), since a stored schedule is a second answer that can disagree. */
export function dueAt(
  job: Job,
  recent: readonly PastRun[],
  steady = false,
  now = Date.now(),
): number {
  // Only ever later: a short wait the server asks for never cuts a longer backoff.
  return Math.max(scheduledAt(job, recent, steady, now), pausedUntil(recent));
}

function scheduledAt(job: Job, recent: readonly PastRun[], steady: boolean, now: number): number {
  const latest = recent.find((run) => run.finishedAtMs !== undefined);
  if (latest === undefined) return 0;
  // A run that finished "later" than now was timed before the clock stepped back.
  const settled = Math.min(latest.finishedAtMs as number, now);
  const interval = job.schedule.every * 1_000;

  if (latest.state === "abandoned") return 0;
  if (latest.state === "canceled") return settled + interval;

  const streak = failureStreak(recent);
  if (streak > 0) {
    return settled + Math.max(interval, retryBackoff(streak));
  }
  const cycling = cycles(recent, latest);
  // A steady job watches edits a person expects picked up soon; going round is not one.
  if (steady) return settled + grown(interval, cycling);
  return settled + grown(interval, Math.max(cycling, repeats(recent, latest)));
}

/** The ceiling caps the growth, never the interval, or a daily job would run half-hourly. */
function grown(interval: number, doublings: number): number {
  return Math.max(interval, Math.min(interval * 2 ** doublings, QUIET_CEILING_MS));
}

const WATCH_GAP_FLOOR_MS = 30_000;

/**
 * Watched runs in a row that `selfStarted` names double the gap, so a job re-triggering itself
 * cannot loop while a person's stray edits never wait. What they changed does not count: a run
 * that rewrites the same items every time wakes its own watch just as an idle one does.
 */
export function watchDueAt(
  recent: readonly RunRecord[],
  selfStarted: (run: RunRecord) => boolean,
  now = Date.now(),
): number {
  let repeats = 0;
  for (const run of recent) {
    if (run.trigger !== "watch" || run.finishedAtMs === undefined) break;
    if (!selfStarted(run)) break;
    repeats += 1;
  }
  const latest = recent.at(0)?.finishedAtMs;
  if (repeats < 2 || latest === undefined) return 0;
  return (
    Math.min(latest, now) + Math.min(QUIET_CEILING_MS, WATCH_GAP_FLOOR_MS * 2 ** (repeats - 2))
  );
}

export function isFailing(recent: readonly RunRecord[]): boolean {
  return failureStreak(recent) > 0;
}

export function failureStreak(recent: readonly RunRecord[]): number {
  let streak = 0;
  for (const run of recent) {
    if (run.finishedAtMs === undefined) continue;
    // An interrupted run is not a failure: a busy afternoon must not read as an outage.
    if (isInterrupted(run.state)) continue;
    if (run.state === "succeeded" || run.state === "attention") break;
    streak += 1;
  }
  return streak;
}

function repeats(recent: readonly RunRecord[], latest: RunRecord): number {
  // Only quiet runs back off: a job that keeps finding changes is still busy.
  if (latest.counts.changed > 0) return 0;
  const key = outcomeKey(latest.state as TerminalRunState, latest.counts);
  let count = 0;
  for (const previous of recent) {
    if (previous.id === latest.id) continue;
    // An edited job is a new question, whatever the last answer was.
    if (previous.configRevision !== latest.configRevision) break;
    if (isActive(previous.state)) break;
    if (outcomeKey(previous.state as TerminalRunState, previous.counts) !== key) break;
    count += 1;
  }
  return count;
}

/**
 * Runs in a row whose changes moved the job's lock back to a state it held a few runs before.
 * Each changed something, but the job is going round rather than getting anywhere.
 */
export function cycles(recent: readonly PastRun[], latest: PastRun): number {
  if (latest.lockDigest === undefined) return 0;
  // An edited job is a new question; an interrupted run recorded nothing.
  const runs = recent.filter(
    (run) => run.configRevision === latest.configRevision && !isInterrupted(run.state),
  );
  let count = 0;
  for (const [index, run] of runs.entries()) {
    // A quiet run breaks the chain, and a run a person asked for starts it again.
    if (run.lockDigest === undefined || run.trigger === "manual") break;
    // Against the last state a run recorded, so a quiet run between two equal ones is no cycle.
    const [previous, ...earlier] = runs
      .slice(index + 1)
      .filter((before) => before.lockDigest !== undefined);
    if (previous === undefined || previous.lockDigest === run.lockDigest) break;
    if (!earlier.some((before) => before.lockDigest === run.lockDigest)) break;
    count += 1;
  }
  return count;
}

function outcomeKey(state: TerminalRunState, counts: RunCounts): string {
  const { examined, changed, skipped, attention, failed } = counts;
  return [state, examined, changed, skipped, attention, failed].join(":");
}
