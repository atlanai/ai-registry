import { statSync } from "node:fs";
import { readRootManifest, resolveRegistry } from "#accounts/registry.ts";
import { FAILURES, isAuthFailure, messageOf } from "#adapter/errors.ts";
import { plural, sanitizeText } from "#adapter/text.ts";
import type { Check, JobHealth, JobProblem } from "#cli/commands/doctor/result.ts";
import type { Job, RegistryConfig } from "#core/config/model.ts";
import { failureReasons } from "#core/console/runs.ts";
import { isInterrupted, isTerminal, type RunRecord } from "#core/run/model.ts";
import { ago, shellWord } from "#core/term/format.ts";
import {
  cycles,
  failureStreak,
  QUIET_LOOKBACK,
  type SchedulingStore,
  withScheduling,
} from "#daemon/runs/failure.ts";
import { runDatabasePath, SqliteRunStore } from "#daemon/runs/store.ts";
import { RUN_HISTORY_PER_JOB } from "#daemon/runs/store-schema.ts";

const HOUR_MS = 60 * 60_000;
/** One run every five minutes, each a read of the registry, whoever keeps writing there. */
const BUSY_FLOOR = 12;
const SIGN_IN_CODES = new Set(
  FAILURES.filter(isAuthFailure).map((failure) => `adapter_${failure}`),
);

interface History {
  runs: readonly RunRecord[];
  /** Runs that put the lock back, by the scheduler's own `cycles()`. */
  cycling: number;
}

export interface JobsRead {
  jobs: JobHealth[];
  /** Why the run history could not be read, when it could not. */
  unreadable?: string;
}

/** Reads run history straight from its database, so it works with the daemon down. */
export async function readJobHealth(config: RegistryConfig): Promise<JobsRead> {
  if (config.jobs.length === 0) return { jobs: [] };
  const byJob = new Map<string, History>();
  let unreadable: string | undefined;
  try {
    // No database, or an empty file, means no run yet.
    if ((statSync(runDatabasePath(), { throwIfNoEntry: false })?.size ?? 0) > 0) {
      const store = await SqliteRunStore.openReadOnly(runDatabasePath());
      try {
        for (const job of config.jobs) {
          const runs = store.list({ jobId: job.id, limit: RUN_HISTORY_PER_JOB });
          byJob.set(job.id, { runs, cycling: cycling(store, runs) });
        }
      } finally {
        store.close();
      }
    }
  } catch (error) {
    unreadable = sanitizeText(messageOf(error), 500);
  }
  const failed = [...byJob.values()].flatMap(({ runs }) => {
    const last = lastOf(runs);
    return last?.errorCode === undefined ? [] : [last.id];
  });
  const reasons = await failureReasons(new Set(failed));
  const signsIn = await registriesThatSignIn(config, byJob);
  const jobs = config.jobs.map((job) =>
    jobHealth(job, byJob.get(job.id), reasons, signsIn, config.paused),
  );
  return unreadable === undefined ? { jobs } : { jobs, unreadable };
}

/** `aireg auth login` refuses a registry whose adapter keeps no sign-in. */
async function registriesThatSignIn(
  config: RegistryConfig,
  byJob: ReadonlyMap<string, History>,
): Promise<Map<string, string>> {
  const byAccount = new Map<string, string>();
  const refused = new Set(
    config.jobs.flatMap((job) => {
      const code = lastOf(byJob.get(job.id)?.runs ?? [])?.errorCode;
      return SIGN_IN_CODES.has(code ?? "") ? [job.account] : [];
    }),
  );
  if (refused.size === 0) return byAccount;
  const manifest = await readRootManifest().catch(() => undefined);
  if (manifest === undefined) return byAccount;
  for (const account of config.accounts.filter(({ id }) => refused.has(id))) {
    try {
      const resolved = await resolveRegistry(manifest, account.registry, "user");
      if (resolved.adapter.auth?.login !== undefined) byAccount.set(account.id, account.registry);
    } catch {
      // An undeclared registry fails the job on its own; the runs and logs say why.
    }
  }
  return byAccount;
}

/** Over runs that finished on their own: one running or cut off has left no lock. */
function cycling(store: SchedulingStore, runs: readonly RunRecord[]): number {
  const finished = runs.filter((run) => isTerminal(run.state) && !isInterrupted(run.state));
  const recent = withScheduling(store, finished.slice(0, QUIET_LOOKBACK));
  const [latest] = recent;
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
  signsIn: ReadonlyMap<string, string>,
  paused: boolean,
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
      failed: hour.filter((run) => run.errorCode !== undefined && !isInterrupted(run.state)).length,
    },
    failing: failureStreak(runs),
    ...(last === undefined ? {} : { last }),
    ...(reason === undefined ? {} : { reason }),
  };
  // Only a job that runs on its own has a problem; the `jobs` check names a pause.
  if (paused || !job.schedule.enabled || last === undefined) return health;
  const problem = problemOf(health, history?.cycling ?? 0);
  if (problem === undefined) return health;
  return { ...health, problem, fix: fixFor(problem, job, last, signsIn.get(job.account)) };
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
  registry: string | undefined,
): string {
  const runs = `aireg job runs ${shellWord(last.id)}`;
  if (problem === "busy") return `aireg job runs --job ${shellWord(job.id)}`;
  if (problem !== "failing") return runs;
  if (registry !== undefined && SIGN_IN_CODES.has(last.errorCode ?? "")) {
    return `aireg auth login ${shellWord(registry)} && aireg job start ${shellWord(job.id)}`;
  }
  return `${runs} && aireg logs --daemon --grep ${shellWord(last.id)}`;
}

const SAYS: Record<JobProblem, (job: JobHealth) => string> = {
  failing: (job) =>
    `${job.name} failed its last ${plural(job.failing, "run")}${job.last?.errorCode === undefined ? "" : ` (${job.last.errorCode})`}`,
  cycling: (job) =>
    `${job.name} keeps undoing its own changes, putting back what an earlier run installed`,
  busy: (job) => `${job.name} was started ${job.lastHour.watch} times in the last hour by edits`,
  attention: (job) => `${job.name} left items that need your attention`,
};

/** One check over every job; the `jobs` list holds the evidence. */
export function jobsCheck({ jobs, unreadable }: JobsRead, paused: boolean): Check {
  if (jobs.length === 0) return { name: "jobs", ok: true, info: true, detail: "none" };
  // The daemon rebuilds or moves aside history it cannot read; doctor only reports it.
  if (unreadable !== undefined) {
    return { name: "jobs", ok: false, detail: `run history cannot be read: ${unreadable}` };
  }
  if (paused) {
    return {
      name: "jobs",
      ok: true,
      detail: "paused, so no job runs on its schedule",
      fix: "aireg job resume",
    };
  }
  const flagged = jobs.filter((job) => job.problem !== undefined);
  const off = jobs.filter((job) => !job.enabled);
  // Switched off on purpose, often: suggested alone, never inside the fix for a job in trouble.
  const enable =
    flagged.length > 0 ? [] : off.map((job) => `aireg job enable ${shellWord(job.id)}`);
  const fix = unique([...flagged.map((job) => job.fix ?? ""), ...enable]);
  if (flagged.length === 0) {
    const newest = Math.min(
      Math.max(...jobs.map((job) => job.last?.finishedAtMs ?? 0)),
      Date.now(),
    );
    const requested = jobs.reduce((sum, job) => sum + job.lastHour.runs, 0);
    // Runs canceled for another writer finish none; say so rather than that none ran.
    const none =
      requested === 0
        ? "no run completed yet"
        : `${plural(requested, "run")} this hour, none completed`;
    const when = newest === 0 ? none : `last run ${ago(newest)}`;
    const disabled = off.length === 0 ? "" : `, ${off.length} disabled`;
    const detail = `${plural(jobs.length, "job")}${disabled}, ${when}`;
    return fix === ""
      ? { name: "jobs", ok: true, detail }
      : { name: "jobs", ok: true, detail, fix };
  }
  const says = flagged.map((job) => SAYS[job.problem as JobProblem](job));
  if (off.length > 0) says.push(`${plural(off.length, "job")} disabled`);
  return {
    name: "jobs",
    // A job that fails or goes round gets nowhere; the others are worth a look.
    ok: !flagged.some((job) => job.problem === "failing" || job.problem === "cycling"),
    detail: says.join("; "),
    fix,
  };
}

/** Two jobs refused by one registry need one sign-in. */
function unique(fixes: readonly string[]): string {
  return [...new Set(fixes.flatMap((fix) => fix.split(" && ")).filter((part) => part !== ""))].join(
    " && ",
  );
}
