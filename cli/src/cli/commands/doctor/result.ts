import type { Capabilities } from "#adapter/contract.ts";
import type { RunRecord } from "#core/run/model.ts";

export interface DoctorResult {
  /** How many checks are not ok. */
  problems: number;
  checks: Check[];
  adapters: LoadedAdapter[];
  /** Each background job and what its recent runs did. */
  jobs: JobHealth[];
}

export interface Check {
  /** Stable, so a script or an agent can match on it. */
  name: string;
  ok: boolean;
  detail: string;
  /** What fixes or improves it; commands joined with ` && ` print one per line. */
  fix?: string;
  /** Worth knowing, with nothing to do. */
  info?: boolean;
}

interface LoadedAdapter {
  id: string;
  displayName: string;
  capabilities: Capabilities;
}

/**
 * `failing` runs back off; `cycling` keeps putting its lock back; `busy` is woken over and over by
 * edits to its folders, its own included; `attention` ended on items a person must look at.
 */
export const JOB_PROBLEMS = ["failing", "cycling", "busy", "attention"] as const;
export type JobProblem = (typeof JOB_PROBLEMS)[number];

export interface JobHealth {
  id: string;
  name: string;
  enabled: boolean;
  /** Runs requested in the last hour: all, started by edits, that changed something, that failed. */
  lastHour: { runs: number; watch: number; changed: number; failed: number };
  /** Failed runs in a row, newest first; the daemon waits longer between them. */
  failing: number;
  /** The newest run that finished on its own, not canceled or cut off, as `aireg job runs` shows it. */
  last?: RunRecord;
  /** Why `last` failed, from the daemon's log. */
  reason?: string;
  problem?: JobProblem;
  /** Commands that fix it or show why, joined with ` && `. */
  fix?: string;
}
