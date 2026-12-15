import { existsSync } from "node:fs";
import { plural } from "#adapter/text.ts";
import type { Check, JobHealth, JobProblem, LastRun } from "#cli/commands/doctor/result.ts";
import type { RegistryConfig } from "#core/config/model.ts";
import { failureReasons } from "#core/console/runs.ts";
import { isInterrupted, isTerminal, type RunRecord } from "#core/run/model.ts";
import { ago } from "#core/term/format.ts";
import { failureStreak } from "#daemon/runs/failure.ts";
import { runDatabasePath, SqliteRunStore } from "#daemon/runs/store.ts";

const HOUR_MS = 60 * 60_000;
/** Enough to count a busy hour without reading the whole history. */
const HISTORY = 100;
/** Watch-started runs past this in an hour mean something keeps waking the job. */
const BUSY_FLOOR = 12;
/** Finished runs in a row, all within the hour, that each changed something. */
const UNSETTLED_RUNS = 4;

/** Reads run history straight from its database, so it works with the daemon down. */
export async function readJobHealth(config: RegistryConfig): Promise<JobHealth[]> {
  if (config.jobs.length === 0) return [];
  const byJob = new Map<string, RunRecord[]>();
  // No database yet means no run yet; opening one would create it.
  if (existsSync(runDatabasePath())) {
    const store = await SqliteRunStore.open(runDatabasePath());
    try {
      for (const job of config.jobs)
        byJob.set(job.id, store.list({ jobId: job.id, limit: HISTORY }));
    } finally {
      store.close();
    }
  }
  const failed = [...byJob.values()].flatMap((runs) =>
    runs.flatMap((run) => (run.errorCode === undefined ? [] : [run.id])),
  );
  return jobHealth(config, byJob, await failureReasons(new Set(failed)));
}

function jobHealth(
  config: RegistryConfig,
  byJob: ReadonlyMap<string, readonly RunRecord[]>,
  reasons: ReadonlyMap<string, string>,
  now = Date.now(),
): JobHealth[] {
  return config.jobs.map((job) => {
    const runs = byJob.get(job.id) ?? [];
    const hour = runs.filter((run) => run.requestedAtMs >= now - HOUR_MS);
    const latest = runs.find((run) => isTerminal(run.state));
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
      ...(latest === undefined ? {} : { last: lastRun(latest, reasons) }),
    };
    const problem = job.schedule.enabled ? problemOf(health, runs, now) : undefined;
    if (problem === undefined || latest === undefined) return health;
    return { ...health, problem, fix: fixFor(problem, health.id, latest.id) };
  });
}

function lastRun(run: RunRecord, reasons: ReadonlyMap<string, string>): LastRun {
  const reason = reasons.get(run.id);
  return {
    id: run.id,
    state: run.state,
    trigger: run.trigger,
    ...(run.finishedAtMs === undefined ? {} : { finishedAtMs: run.finishedAtMs }),
    counts: run.counts,
    ...(run.errorCode === undefined ? {} : { errorCode: run.errorCode }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function problemOf(
  health: JobHealth,
  runs: readonly RunRecord[],
  now: number,
): JobProblem | undefined {
  if (health.failing > 0) return "failing";
  if (health.lastHour.watch > BUSY_FLOOR) return "busy";
  // A job that has converged changes nothing on most runs; one that changes something every
  // run is undoing its own work, or another writer's.
  const finished = runs.filter((run) => isTerminal(run.state) && !isInterrupted(run.state));
  const newest = finished.slice(0, UNSETTLED_RUNS);
  const unsettled =
    newest.length === UNSETTLED_RUNS &&
    newest.every((run) => run.counts.changed > 0 && run.requestedAtMs >= now - HOUR_MS);
  return unsettled ? "unsettled" : undefined;
}

function fixFor(problem: JobProblem, jobId: string, runId: string): string {
  if (problem === "failing")
    return `aireg job runs ${runId} && aireg logs --daemon --grep ${runId}`;
  if (problem === "busy") return `aireg job runs --job ${jobId}`;
  return `aireg job runs ${runId}`;
}

const SAYS: Record<JobProblem, (job: JobHealth) => string> = {
  failing: (job) =>
    `${job.name} failed its last ${plural(job.failing, "run")}${job.last?.errorCode === undefined ? "" : ` (${job.last.errorCode})`}, so the daemon waits longer between tries`,
  busy: (job) => `${job.name} was started ${job.lastHour.watch} times in the last hour by edits`,
  unsettled: (job) => `${job.name} changed something on each of its last ${UNSETTLED_RUNS} runs`,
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
    ok: !flagged.some((job) => job.problem === "failing"),
    detail: flagged.map((job) => SAYS[job.problem as JobProblem](job)).join("; "),
    fix: flagged.map((job) => job.fix).join(" && "),
  };
}
