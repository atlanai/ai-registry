import { existsSync } from "node:fs";
import { FAILURES, isAuthFailure } from "#adapter/errors.ts";
import { plural } from "#adapter/text.ts";
import type { Check, JobHealth, JobProblem } from "#cli/commands/doctor/result.ts";
import type { Account, Job, RegistryConfig } from "#core/config/model.ts";
import { failureReasons } from "#core/console/runs.ts";
import { isInterrupted, isTerminal, type RunRecord } from "#core/run/model.ts";
import { ago, shellWord } from "#core/term/format.ts";
import { cycles, failureStreak, type LockDigests, QUIET_LOOKBACK, withLockDigests } from "#daemon/runs/failure.ts";
import { runDatabasePath, SqliteRunStore } from "#daemon/runs/store.ts";

const HOUR_MS = 60 * 60_000;
/** Enough to count a busy hour without reading the whole history. */
const HISTORY = 100;
/**
 * Above the most runs a job that wakes itself gets in an hour once the daemon backs it off, so
 * past this the edits come from something else.
 */
const BUSY_FLOOR = 12;
const SIGN_IN_CODES = new Set(
  FAILURES.filter(isAuthFailure).map((failure) => `adapter_${failure}`),
);

interface History {
  runs: readonly RunRecord[];
  /** The scheduler's count of runs that put the lock back, so doctor and the backoff agree. */
  cycling: number;
}

/** Reads run history straight from its database, so it works with the daemon down. */
export async function readJobHealth(config: RegistryConfig): Promise<JobHealth[]> {
  if (config.jobs.length === 0) return [];
  const byJob = new Map<string, History>();
  // No database yet means no run yet; opening one would create it.
  if (existsSync(runDatabasePath())) {
    const store = await SqliteRunStore.open(runDatabasePath());
    try {
      for (const job of config.jobs) {
        const runs = store.list({ jobId: job.id, limit: HISTORY });
        byJob.set(job.id, { runs, cycling: cycling(store, runs) });
      }
    } finally {
      store.close();
    }
  }
  const failed = [...byJob.values()].flatMap(({ runs }) => {
    const last = lastOf(runs);
    return last?.errorCode === undefined ? [] : [last.id];
  });
  const reasons = await failureReasons(new Set(failed));
  return config.jobs.map((job) => jobHealth(job, byJob.get(job.id), reasons, config.accounts));
}

function cycling(store: LockDigests, runs: readonly RunRecord[]): number {
  const recent = withLockDigests(store, runs.slice(0, QUIET_LOOKBACK));
  const latest = recent.find((run) => run.finishedAtMs !== undefined);
  return latest === undefined ? 0 : cycles(recent, latest);
}

/** Canceled and abandoned runs are passed over, as the failure streak passes over them. */
function lastOf(runs: readonly RunRecord[]): RunRecord | undefined {
  return runs.find((run) => isTerminal(run.state) && !isInterrupted(run.state));
}

function jobHealth(
  job: Job,
  history: History | undefined,
  reasons: ReadonlyMap<string, string>,
  accounts: readonly Account[],
  now = Date.now(),
): JobHealth {
  const runs = history?.runs ?? [];
  const hour = runs.filter((run) => run.requestedAtMs >= now - HOUR_MS);
  const last = lastOf(runs);
  const reason = last === undefined ? undefined : reasons.get(last.id);
  const health: JobHealth = {
    id: job.id,
    name: job.name ?? job.id,
    enabled: job.schedule.enabled,
    lastHour: {
      runs: hour.length,
      watch: hour.filter((run) => run.trigger === "watch").length,
      changed: hour.filter((run) => run.counts.changed > 0).length,
      failed: hour.filter((run) => run.errorCode !== undefined).length,
    },
    failing: failureStreak(runs),
    ...(last === undefined ? {} : { last }),
    ...(reason === undefined ? {} : { reason }),
  };
  if (!job.schedule.enabled || last === undefined) return health;
  const problem = problemOf(health, history?.cycling ?? 0);
  if (problem === undefined) return health;
  return { ...health, problem, fix: fixFor(problem, job, last, accounts) };
}

function problemOf(health: JobHealth, cycling: number): JobProblem | undefined {
  if (health.failing > 0) return "failing";
  if (cycling > 0) return "cycling";
  if (health.lastHour.watch > BUSY_FLOOR) return "busy";
  if (health.last?.state === "attention") return "attention";
  return undefined;
}

function fixFor(
  problem: JobProblem,
  job: Job,
  last: RunRecord,
  accounts: readonly Account[],
): string {
  const runs = `aireg job runs ${last.id}`;
  if (problem === "busy") return `aireg job runs --job ${shellWord(job.id)}`;
  if (problem !== "failing") return runs;
  const registry = accounts.find((account) => account.id === job.account)?.registry;
  if (registry !== undefined && SIGN_IN_CODES.has(last.errorCode ?? "")) {
    return `aireg auth login ${shellWord(registry)} && aireg job start ${shellWord(job.id)}`;
  }
  return `${runs} && aireg logs --daemon --grep ${last.id}`;
}

const SAYS: Record<JobProblem, (job: JobHealth) => string> = {
  failing: (job) =>
    `${job.name} failed its last ${plural(job.failing, "run")}${job.last?.errorCode === undefined ? "" : ` (${job.last.errorCode})`}, so the daemon waits longer between tries`,
  cycling: (job) =>
    `${job.name} keeps undoing its own changes, putting back what an earlier run installed`,
  busy: (job) => `${job.name} was started ${job.lastHour.watch} times in the last hour by edits`,
  attention: (job) => `${job.name} left items that need your attention`,
};

/** One check over every job; the `jobs` list holds the evidence. */
export function jobsCheck(jobs: readonly JobHealth[], paused: boolean): Check {
  if (jobs.length === 0) return { name: "jobs", ok: true, info: true, detail: "none" };
  if (paused) {
    return {
      name: "jobs",
      ok: true,
      detail: "paused, so no job runs on its schedule",
      fix: "aireg job resume",
    };
  }
  const flagged = jobs.filter((job) => job.problem !== undefined);
  if (flagged.length === 0) {
    const newest = Math.max(...jobs.map((job) => job.last?.finishedAtMs ?? 0));
    const when = newest === 0 ? "no run yet" : `last run ${ago(newest)}`;
    return { name: "jobs", ok: true, detail: `${plural(jobs.length, "job")}, ${when}` };
  }
  return {
    name: "jobs",
    // A job that fails or goes round gets nowhere; the others are worth a look.
    ok: !flagged.some((job) => job.problem === "failing" || job.problem === "cycling"),
    detail: flagged.map((job) => SAYS[job.problem as JobProblem](job)).join("; "),
    fix: flagged.map((job) => job.fix).join(" && "),
  };
}
