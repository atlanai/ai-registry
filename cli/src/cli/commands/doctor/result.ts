import type { Capabilities } from "#adapter/contract.ts";
import type { RunCounts, RunState, RunTrigger } from "#core/run/model.ts";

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

/** `failing` runs back off; `busy` keeps being woken; `unsettled` changes something every run. */
export const JOB_PROBLEMS = ["failing", "busy", "unsettled"] as const;
export type JobProblem = (typeof JOB_PROBLEMS)[number];

export interface JobHealth {
  id: string;
  name: string;
  enabled: boolean;
  /** Runs requested in the last hour: all, started by edits, that changed something, that failed. */
  lastHour: { runs: number; watch: number; changed: number; failed: number };
  /** Failed runs in a row, newest first; the daemon waits longer between them. */
  failing: number;
  last?: LastRun;
  problem?: JobProblem;
  /** Commands that show why, joined with ` && `. */
  fix?: string;
}

/** The newest finished run. */
export interface LastRun {
  id: string;
  state: RunState;
  trigger: RunTrigger;
  finishedAtMs?: number;
  counts: RunCounts;
  errorCode?: string;
  /** Why it failed, from the daemon's log. */
  reason?: string;
}
