import { randomUUID } from "node:crypto";
import { resolveAccount } from "#accounts/service.ts";
import { sha256 } from "#adapter/spec/canonical.ts";
import { quoted } from "#adapter/text.ts";
import { stopGit } from "#adapters/git/api.ts";
import { expandSteps, orderSteps } from "#core/config/jobs.ts";
import { type Account, isScopeStep, type Job, type RegistryConfig } from "#core/config/model.ts";
import { readConfig } from "#core/config/repository.ts";
import type { StepContribution, StepRunResult } from "#core/host/extend.ts";
import { stepContribution, stepOn } from "#core/host/load.ts";
import { formatLock, readLock } from "#core/lock.ts";
import { nullLogger } from "#core/log/logger.ts";
import type { Logger } from "#core/log/model.ts";
import { attributionOf, withRun } from "#core/run/attribution.ts";
import {
  addCounts,
  EMPTY_RUN_COUNTS,
  isActive,
  type RunCounts,
  type RunEvent,
  RunEventType,
  type RunMode,
  type RunRecord,
  type RunTrigger,
  type TerminalRunState,
} from "#core/run/model.ts";
import type { AppendRunEvent, CreateRun, RunStore } from "#core/run/store.ts";
import type { SyncOperation } from "#core/sync/policy.ts";
import { settledWithin } from "#core/wait.ts";
import { extensionHost } from "#daemon/extension-host.ts";
import { noJob, noJobAccount, runningAlready } from "#daemon/rpc/errors.ts";
import { scopeRoots } from "#engine/scope/locate.ts";
import type { SyncExecutionHooks } from "#engine/sync/decide.ts";
import { executeSync } from "#engine/sync/execute.ts";
import { syncOptions } from "#engine/sync/inspect.ts";
import type { RunScope } from "#engine/sync/narrow.ts";
import { type ScopeWork, workOf } from "#engine/sync/work.ts";
import { CANCELED, classifyFailure, notBefore, SHUTDOWN, TIMED_OUT } from "./failure.ts";

/** Which terminal state wins when steps disagree. */
const WORSE = {
  succeeded: 0,
  attention: 1,
  partial: 2,
  canceled: 3,
  timed_out: 4,
  failed: 5,
  abandoned: 6,
} as const satisfies Record<TerminalRunState, number>;

const RUN_TIMEOUT_MS = 30 * 60 * 1_000;
/**
 * How long a run may ignore its abort before it is settled without it. Code that never checks
 * its signal would otherwise hold the run, and its job, for good.
 */
const ABORT_GRACE_MS = 30 * 1_000;
const STOP_GRACE_MS = 15 * 1_000;

/** Outlives the hooks, so a failed run still reports what got through. */
interface Tally {
  step: string;
  changed: number;
}

interface Target {
  job: Job;
  account: Account;
}

interface RunOptions {
  /** Narrows this run only; the job covers what its manifest declares. */
  refs?: RunScope;
  /** Forces one artifact's operation, so a resolved conflict is an ordinary run. */
  overrides?: ReadonlyMap<string, SyncOperation>;
  /** Never persisted, so the run records no job id and the one-run-per-job index skips it. */
  ephemeral?: Target;
}

export interface SyncRunnerOptions {
  version?: string;
  log?: Logger;
}

interface RunRequest extends Target {
  run: RunRecord;
  refs: RunScope;
  overrides: ReadonlyMap<string, SyncOperation> | undefined;
}

interface RunEnd {
  signal: AbortSignal;
  error: unknown;
  counts: RunCounts;
}

export class SyncRunner {
  readonly #controllers = new Map<string, AbortController>();
  readonly #workers = new Map<string, Promise<void>>();
  /** A one-off request has no job to hold it to one live run. */
  readonly #oneOff = new Map<string, string>();
  readonly #store: RunStore;
  readonly #emit: (event: RunEvent) => void;
  readonly #version: string;
  readonly #log: Logger;

  constructor(
    store: RunStore,
    emit: (event: RunEvent) => void,
    { version = "0.0.0-dev", log = nullLogger() }: SyncRunnerOptions = {},
  ) {
    this.#store = store;
    this.#emit = emit;
    this.#version = version;
    this.#log = log;
  }

  async start(
    jobId: string,
    mode: RunMode,
    trigger: RunTrigger,
    { refs, overrides, ephemeral }: RunOptions = {},
  ): Promise<RunRecord> {
    const config = await readConfig();
    const { job, account } = ephemeral ?? resolveTarget(config, jobId);
    // One live run per job is a unique index, so a repeated request joins the run in flight.
    const existing = ephemeral === undefined ? this.#store.activeJob(jobId) : undefined;
    if (existing !== undefined && existing.mode === mode) return existing;
    if (existing !== undefined) {
      throw runningAlready(jobId, existing.mode);
    }
    // The index never sees a one-off run's fresh job id, so join a repeated `aireg sync` here.
    const asked = ephemeral === undefined ? undefined : oneOffKey(ephemeral, mode, refs, overrides);
    const joined = asked === undefined ? undefined : this.#store.get(this.#oneOff.get(asked) ?? "");
    if (joined !== undefined && isActive(joined.state)) return joined;
    const now = Date.now();
    const input: CreateRun = {
      id: `run_${randomUUID()}`,
      ...(ephemeral === undefined ? { jobId } : {}),
      accountId: account.id,
      configRevision: config.revision,
      mode,
      trigger,
      requestedAtMs: now,
      deadlineAtMs: now + RUN_TIMEOUT_MS,
    };
    const run = this.#store.create(input);
    this.#emitLast(run.id);
    if (asked !== undefined) this.#oneOff.set(asked, run.id);
    const worker = this.#execute({ run, job, account, refs, overrides });
    this.#workers.set(run.id, worker);
    void worker
      .finally(() => {
        this.#workers.delete(run.id);
        if (asked !== undefined && this.#oneOff.get(asked) === run.id) this.#oneOff.delete(asked);
      })
      // The worker settles its own run.
      .catch(() => {});
    return run;
  }

  cancel(runId: string): RunRecord | undefined {
    const run = this.#store.get(runId);
    if (run === undefined || !isActive(run.state)) return run;
    this.#controllers.get(runId)?.abort(CANCELED);
    return this.#store.get(runId);
  }

  async stop(): Promise<void> {
    for (const controller of this.#controllers.values()) controller.abort(SHUTDOWN);
    // A git started without the run's signal would otherwise hold the stop open.
    stopGit();
    await settledWithin(this.#workers.values(), STOP_GRACE_MS);
  }

  async #execute(request: RunRequest): Promise<void> {
    const { run, job } = request;
    const controller = new AbortController();
    this.#controllers.set(run.id, controller);
    const tally: Tally = { step: "starting", changed: 0 };
    const { signal } = controller;
    let watchdog: NodeJS.Timeout | undefined;
    const timer = setTimeout(
      () => {
        controller.abort(TIMED_OUT);
        watchdog = setTimeout(() => {
          this.#finishFailure(request, {
            signal,
            error: TIMED_OUT,
            counts: { ...EMPTY_RUN_COUNTS, changed: tally.changed, failed: 1 },
          });
          // Not awaited: whatever ignored the abort may never return.
          this.#controllers.delete(run.id);
          this.#workers.delete(run.id);
        }, ABORT_GRACE_MS);
        watchdog.unref();
      },
      Math.max(0, run.deadlineAtMs - Date.now()),
    );
    const startedAtMs = Date.now();
    const log = this.#log.child({
      runId: run.id,
      jobId: job.id,
      mode: run.mode,
      trigger: run.trigger,
    });
    try {
      this.#store.start(run.id, "starting", startedAtMs);
      log.info("run started");
      this.#emitLast(run.id);
      const attribution = attributionOf(run, expandSteps(job.steps));
      const result = await withRun(attribution, () => this.#run(request, signal, tally));
      if (signal.aborted) {
        this.#finishFailure(request, { signal, error: signal.reason, counts: result.counts });
        return;
      }
      if (!this.#running(run.id)) return;
      const settled = Date.now();
      this.#store.finish(run.id, {
        state: result.state,
        finishedAtMs: settled,
        ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
        ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
        ...(result.lockDigest === undefined ? {} : { lockDigest: result.lockDigest }),
      });
      log.info("run finished", { state: result.state, durationMs: settled - startedAtMs });
      this.#emitLast(run.id);
    } catch (error) {
      this.#finishFailure(request, {
        signal,
        error,
        counts: { ...EMPTY_RUN_COUNTS, changed: tally.changed, failed: 1 },
      });
    } finally {
      clearTimeout(timer);
      clearTimeout(watchdog);
      this.#controllers.delete(run.id);
    }
  }

  async #run(
    { run, job, account, refs, overrides }: RunRequest,
    signal: AbortSignal,
    tally: Tally,
  ): Promise<StepRunResult & { lockDigest?: string }> {
    const hooks = this.#hooks(run.id, tally);
    const ordered = orderSteps(expandSteps(job.steps));
    if ("cycle" in ordered) {
      throw new Error(
        `Job ${quoted(job.id)} has steps that wait on each other: ${ordered.cycle.join(" → ")}.`,
      );
    }

    // One pass: a publish after a separate pull would read a tree the pull had moved.
    const work = workOf({ id: job.id, account: account.id, steps: ordered.order });
    const adapters = ordered.order.filter((step) => !isScopeStep(step));

    let counts = { ...EMPTY_RUN_COUNTS };
    let state: TerminalRunState = "succeeded";
    let errorCode: string | undefined;
    let retryable: boolean | undefined;
    let lockDigest: string | undefined;

    if (work.steps.length > 0) {
      const result = await executeSync({
        work,
        account,
        mode: run.mode,
        refs,
        signal,
        hooks,
        overrides,
      });
      counts = result.counts;
      state = result.state;
      errorCode = result.errorCode;
      retryable = result.retryable;
      // This job's own changes, read right after them; another job can still slip in between.
      if (result.counts.changed > 0) lockDigest = await lockDigestOf(work);
    }

    for (const step of adapters) {
      if (signal.aborted) break;
      const handler = await stepHandler(step.kind, account, work);
      if (handler === undefined) {
        throw new Error(
          `No installed adapter runs ${quoted(step.kind)} steps. Install one with \`aireg adapter install\`.`,
        );
      }
      const result = await handler.run({
        step,
        account,
        store: this.#store,
        runId: run.id,
        version: this.#version,
        signal,
        hooks,
        host: extensionHost(this.#version),
      });
      counts = addCounts(counts, result.counts);
      if (WORSE[result.state] > WORSE[state]) {
        state = result.state;
        errorCode = result.errorCode;
        retryable = result.retryable;
      }
    }

    return {
      counts,
      state,
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(retryable === undefined ? {} : { retryable }),
      ...(lockDigest === undefined ? {} : { lockDigest }),
    };
  }

  #hooks(runId: string, tally: Tally): SyncExecutionHooks {
    return {
      event: (type, nextPhase, artifact, data) => {
        tally.step = nextPhase;
        this.#log.debug("sync event", { runId, type, phase: nextPhase, artifact });
        this.#record(runId, {
          occurredAtMs: Date.now(),
          eventType: type,
          step: nextPhase,
          ...(artifact === undefined ? {} : { artifact }),
          ...(data === undefined ? {} : { data }),
        });
      },
      item: (artifact, phase, settled, data) => {
        tally.step = phase;
        if (settled.outcome === "changed") tally.changed += 1;
        this.#record(runId, {
          occurredAtMs: Date.now(),
          eventType: RunEventType.ItemSettled,
          step: phase,
          artifact,
          ...settled,
          ...(data === undefined ? {} : { data }),
        });
      },
    };
  }

  #record(runId: string, event: AppendRunEvent & { step: string }): void {
    const recorded = this.#store.progress(runId, event.step, event);
    if (recorded !== undefined) this.#emit(recorded);
  }

  #emitLast(runId: string): void {
    const last = this.#store.lastEvent(runId);
    if (last !== undefined) this.#emit(last);
  }

  /** A run someone canceled must not be written again by the worker still in flight. */
  #running(runId: string): boolean {
    const current = this.#store.get(runId);
    return current !== undefined && isActive(current.state);
  }

  #finishFailure({ run, job }: RunRequest, { signal, error, counts }: RunEnd): void {
    if (!this.#running(run.id)) return;
    const failure = classifyFailure(error, signal.reason, counts.changed);
    // The store keeps only `errorCode`, so this is the only record of the cause.
    this.#log[failure.interrupted ? "warn" : "error"]("run failed", {
      runId: run.id,
      jobId: job.id,
      mode: run.mode,
      trigger: run.trigger,
      state: failure.state,
      errorCode: failure.errorCode,
      retryable: failure.retryable,
      error,
    });
    const finishedAtMs = Date.now();
    const notBeforeMs = notBefore(failure.retryAfterMs, finishedAtMs);
    this.#store.finish(run.id, {
      state: failure.state,
      finishedAtMs,
      errorCode: failure.errorCode,
      retryable: failure.retryable,
      ...(notBeforeMs === undefined ? {} : { notBeforeMs }),
    });
    this.#emitLast(run.id);
  }
}

/** The account's own adapter first, so the folders a step watches come from the code that runs it. */
export async function stepHandler(
  kind: string,
  account: Account,
  { scope, root }: Pick<ScopeWork, "scope" | "root">,
): Promise<StepContribution | undefined> {
  const resolved = await resolveAccount(account, { scope, cwd: root });
  return stepOn(resolved.adapter, kind) ?? (await stepContribution(kind));
}

/** What the run left installed, so the scheduler can tell a job going round from one getting on. */
async function lockDigestOf(work: ScopeWork): Promise<string | undefined> {
  try {
    // Parsed, so formatting alone never reads as a new state.
    return sha256(formatLock(await readLock(scopeRoots(syncOptions(work, undefined), work.root))));
  } catch {
    // Unknown is never a cycle, so the job keeps its plain interval.
    return undefined;
  }
}

/** Leaves out the made-up id, so the same request made twice is recognized as one. */
function oneOffKey(
  { job, account }: Target,
  mode: RunMode,
  refs: RunScope,
  overrides: ReadonlyMap<string, SyncOperation> | undefined,
): string {
  return JSON.stringify([
    account.id,
    mode,
    job.steps,
    refs === undefined ? null : [...refs].sort(),
    [...(overrides ?? [])].sort(),
  ]);
}

function resolveTarget(config: RegistryConfig, jobId: string): Target {
  const job = config.jobs.find(({ id }) => id === jobId);
  if (job === undefined) {
    throw noJob(jobId);
  }
  const account = config.accounts.find(({ id }) => id === job.account);
  if (account === undefined) {
    throw noJobAccount(job.id, job.account);
  }
  return { job, account };
}
