import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Fields } from "#adapter/fields.ts";
import { list, quoted } from "#adapter/text.ts";
import { updateAdapters } from "#core/adapter/installed/update.ts";
import type { Account } from "#core/config/model.ts";
import { readConfig } from "#core/config/repository.ts";
import { removeTokens, tokenVariable, withRegistryTokens } from "#core/env.ts";
import { AiregError, ErrorCode } from "#core/errors.ts";
import { nullLogger } from "#core/log/logger.ts";
import type { Logger } from "#core/log/model.ts";
import { installCrashHandlers, openDaemonLog } from "#core/log/open.ts";
import { DAEMON_STDERR_FILE, logPath, trimCapture } from "#core/log/sink.ts";
import { NAME } from "#core/product.ts";
import {
  ACTIVE_RUN_STATES,
  isRunMode,
  isTerminal,
  RUN_MODES,
  RUN_STATES,
  RunErrorCode,
  type RunEvent,
  type RunRecord,
} from "#core/run/model.ts";
import { MAX_PAGE_SIZE } from "#core/run/store.ts";
import { scopeName, toolHome, userScopeDir } from "#core/store/paths.ts";
import { refreshAutostart, supervised } from "#daemon/autostart/index.ts";
import { RESTART_EXIT_CODE } from "#daemon/autostart/model.ts";
import { CacheSweep } from "#daemon/cache-sweep.ts";
import { loginAccount, logoutAccount, removeAccount } from "#daemon/handlers/account.ts";
import { resolveConflict, startResolution } from "#daemon/handlers/conflict.ts";
import { createJob, patchSettings } from "#daemon/handlers/job.ts";
import * as inputs from "#daemon/handlers/params.ts";
import { startDaemon } from "#daemon/process/lifecycle.ts";
import { liveDaemonPid, releaseDaemonPid, writeDaemonPid } from "#daemon/process/pid-file.ts";
import { privateDirectory, rpcEndpoint } from "#daemon/rpc/endpoint.ts";
import { invalidParams, noJob, noRun } from "#daemon/rpc/errors.ts";
import { type DaemonInfo, PROTOCOL_VERSION, type RpcContext } from "#daemon/rpc/methods.ts";
import { DaemonAlreadyRunningError, RpcServer } from "#daemon/rpc/server.ts";
import { SyncRunner } from "#daemon/runs/runner.ts";
import { JobScheduler } from "#daemon/runs/scheduler.ts";
import { runDatabasePath, SqliteRunStore } from "#daemon/runs/store.ts";
import { applyDaemonAdapterUpdate } from "#daemon/updates/adapter-update.ts";
import {
  applyDaemonCliUpdate,
  applyDaemonFollowInstalled,
  DaemonMinUpdate,
  FOLLOW_INTERVAL_MS,
} from "#daemon/updates/cli-update.ts";
import { jobOfWork, type ScopeWork } from "#engine/sync/work.ts";

const EVENT_PAGE_SIZE = 200;

const HOME_WATCH_MS = 15_000;
/** Long enough for a sync to finish; a run still going after it is abandoned and retried. */
const DRAIN_MS = 2 * 60_000;
const DRAIN_POLL_MS = 1_000;

/** After the socket answers, so converting a large history never outlasts `daemon start`'s wait. */
const CONVERT_AFTER_MS = 5_000;

export class DaemonRuntime {
  readonly #server: RpcServer;
  readonly #runs: SqliteRunStore;
  readonly #version: string;
  readonly #runner: SyncRunner;
  readonly #scheduler: JobScheduler;
  readonly #minUpdate = new DaemonMinUpdate(() => this.#applyMinUpdate());
  readonly #follow = new DaemonMinUpdate(
    () => applyDaemonFollowInstalled(this.#replaceHooks()),
    FOLLOW_INTERVAL_MS,
  );
  readonly #sweep: CacheSweep;
  readonly #instanceId = `daemon_${randomUUID()}`;
  readonly #startedAtMs = Date.now();
  readonly #stopped = new Set<() => void>();
  readonly #log: Logger;
  #homeWatch: ReturnType<typeof setInterval> | undefined;
  #convert: ReturnType<typeof setTimeout> | undefined;
  #closing: Promise<void> | undefined;
  #exitCode = 0;

  private constructor(runs: SqliteRunStore, version: string, log: Logger) {
    this.#runs = runs;
    this.#version = version;
    this.#log = log;
    this.#server = new RpcServer(log);
    this.#runner = new SyncRunner(runs, (event) => this.#emit(event), { version, log });
    this.#scheduler = new JobScheduler(runs, this.#runner, log);
    this.#sweep = new CacheSweep(log, () => this.#busy() || this.#closing !== undefined);
    this.#register();
  }

  /** Non-zero only when the daemon asks its supervisor to start it again. */
  get exitCode(): number {
    return this.#exitCode;
  }

  static async open(version: string, log: Logger = nullLogger()): Promise<DaemonRuntime> {
    // Reclaiming here would let the loser of the bind race abandon the winner's live runs.
    const store = await SqliteRunStore.open(runDatabasePath(), (to) =>
      log.warn("run history could not be read, so it was moved aside and started again", { to }),
    );
    return new DaemonRuntime(store, version, log);
  }

  async listen(): Promise<void> {
    // A daemon busy starting up can miss the socket probe; its pid file still names it.
    if ((await liveDaemonPid()) !== undefined) throw new DaemonAlreadyRunningError();
    // Only once this owns the endpoint is it safe to declare another process's runs dead.
    const endpoint = rpcEndpoint();
    await privateDirectory(dirname(endpoint));
    await this.#server.listen(endpoint);
    await writeDaemonPid(process.pid);
    const abandoned = this.#runs.abandonActive(Date.now());
    this.#log.debug("reclaimed runs left active by a previous process", { abandoned });
    this.#scheduler.start();
    this.#minUpdate.start();
    this.#follow.start();
    this.#sweep.start();
    this.#convert = setTimeout(() => {
      const converted = this.#runs.convertToIncremental();
      if (!converted) this.#log.warn("run history could not be made to shrink; trying next start");
    }, CONVERT_AFTER_MS);
    this.#convert.unref();
    // A home deleted under it leaves a daemon nobody can reach or stop.
    const home = toolHome();
    this.#homeWatch = setInterval(() => {
      // Trimmed at start alone, a daemon that runs for weeks lets its stderr capture grow unbounded.
      trimCapture(logPath(home, DAEMON_STDERR_FILE));
      if (existsSync(home)) return;
      this.#log.warn("aireg's home is gone, so the daemon is stopping", { home });
      void this.close();
    }, HOME_WATCH_MS);
    this.#homeWatch.unref();
  }

  onceStopped(listener: () => void): void {
    if (this.#closing !== undefined) listener();
    else this.#stopped.add(listener);
  }

  async close(): Promise<void> {
    if (this.#closing === undefined) this.#closing = this.#finish();
    await this.#closing;
    const listeners = [...this.#stopped];
    this.#stopped.clear();
    for (const listener of listeners) listener();
  }

  #register(): void {
    this.#server.methods({
      initialize: async () => ({
        protocolVersion: PROTOCOL_VERSION,
        server: { name: NAME, version: this.#version },
        daemon: this.#daemonInfo(),
      }),
      "state.snapshot": async () => {
        const activeRuns = ACTIVE_RUN_STATES.flatMap((state) =>
          this.#runs.list({ state, limit: MAX_PAGE_SIZE }),
        )
          .sort((left, right) => right.requestedAtMs - left.requestedAtMs)
          .slice(0, MAX_PAGE_SIZE);
        return {
          config: await readConfig(),
          activeRuns,
          daemon: this.#daemonInfo(),
        };
      },
      "settings.patch": async (raw) => patchSettings(raw),
      "job.create": async (raw, context) => createJob(raw, context.signal),
      "conflict.resolve": (raw, context) => resolveConflict(raw, context, this.#runner),
      "account.login": async (raw, context) => {
        const result = await loginAccount(raw, context);
        // Never the credential, only that one was written: enough to answer "am I signed in".
        this.#log.info("account authenticated", { accountId: result.account.id });
        return result;
      },
      "account.logout": async (raw, context) => {
        const result = await logoutAccount(raw, context);
        this.#log.info("account signed out");
        return result;
      },
      "account.remove": async (raw, context) => {
        const result = await removeAccount(raw, context);
        this.#log.info("account removed");
        return result;
      },
      "sync.start": async (raw) => this.#syncStart(raw),
      "sync.resolve": async (raw, context) => this.#syncResolve(raw, context),
      "run.start": async (raw) => this.#start(raw),
      "run.retry": async (raw) => this.#retry(raw),
      "run.list": async (raw) => this.#listRuns(raw),
      "run.get": async (raw) => this.#getRun(raw),
      "run.events": async (raw) => this.#events(raw),
      "run.cancel": async (raw) => this.#cancel(raw),
      shutdown: async () => {
        setImmediate(() => {
          void this.close();
        });
        return { ok: true as const };
      },
    });
  }

  async #listRuns(raw: unknown): Promise<{ runs: RunRecord[] }> {
    const params = inputs.object(raw);
    const limit = inputs.pageLimit(params, "limit", undefined);
    const jobId = inputs.optionalText(params, "jobId");
    const accountId = inputs.optionalText(params, "accountId");
    const state =
      params.state === undefined ? undefined : inputs.oneOf(params, "state", RUN_STATES);
    return {
      runs: this.#runs.list({
        ...(jobId === undefined ? {} : { jobId }),
        ...(accountId === undefined ? {} : { accountId }),
        ...(state === undefined ? {} : { state }),
        ...(limit === undefined ? {} : { limit }),
      }),
    };
  }

  async #getRun(raw: unknown): Promise<{ run: RunRecord }> {
    const runId = inputs.text(inputs.object(raw), "runId");
    const run = this.#runs.get(runId);
    if (run === undefined) throw noRun(runId);
    return { run };
  }

  /** Never written to config, so its run records no job id (`runs.job_id` is nullable). */
  async #foregroundTarget(
    params: Record<string, unknown>,
  ): Promise<{ job: ScopeWork; account: Account }> {
    const registry = inputs.text(params, "registry");
    const config = await readConfig();
    // A public repository or local directory needs no sign-in; this account only names the registry.
    const account = config.accounts.find((entry) => entry.registry === registry) ?? {
      id: `acc_anonymous_${registry}`,
      registry,
    };
    // The runner rebuilds the scope from the root alone, so a user-scope run must be rooted
    // there or every registry looks undeclared.
    const scope = inputs.scope(params, "scope", "project");
    const job: ScopeWork = {
      id: `job_foreground_${randomUUID()}`,
      root: scope === "user" ? userScopeDir() : inputs.absolutePath(params, "root"),
      scope,
      account: account.id,
      policy: inputs.syncPolicy(params, "policy"),
      steps: [],
    };
    return { job, account };
  }

  async #syncStart(raw: unknown): Promise<{ run: RunRecord }> {
    const params = inputs.object(raw);
    const refs = inputs.optionalNames(params, "refs");
    const { job, account } = await this.#foregroundTarget(params);
    return withSuppliedToken(params, async () => ({
      run: await this.#runner.start(job.id, "sync", "manual", {
        ...(refs === undefined ? {} : { refs }),
        ephemeral: { job: jobOfWork(job), account },
      }),
    }));
  }

  async #syncResolve(raw: unknown, context: RpcContext): Promise<{ run: RunRecord }> {
    const params = inputs.object(raw);
    const { job, account } = await this.#foregroundTarget(params);
    return withSuppliedToken(params, () =>
      startResolution(this.#runner, params, job, account, {
        signal: context.signal,
        place: `from ${account.registry} in ${scopeName(job.scope)}`,
        ephemeral: true,
      }),
    );
  }

  async #start(raw: unknown): Promise<{ run: RunRecord }> {
    const params = inputs.object(raw);
    const jobId = inputs.text(params, "jobId");
    const mode = inputs.text(params, "mode");
    const config = await readConfig();
    const job = config.jobs.find(({ id }) => id === jobId);
    if (job === undefined) throw noJob(jobId);
    if (!isRunMode(mode)) {
      throw invalidParams(`Unknown run mode ${quoted(mode)}. Use ${list(RUN_MODES, "or")}.`);
    }
    const refs = inputs.optionalNames(params, "refs");
    return {
      run: await this.#runner.start(jobId, mode, "manual", refs === undefined ? {} : { refs }),
    };
  }

  async #events(raw: unknown): Promise<{ events: RunEvent[]; hasMore: boolean }> {
    const params = inputs.object(raw);
    const runId = inputs.text(params, "runId");
    const run = this.#runs.get(runId);
    if (run === undefined) throw noRun(runId);
    const after = params.afterEventId === undefined ? 0 : inputs.integer(params, "afterEventId");
    if (after < 0) throw invalidParams("afterEventId must not be negative.");
    const limit = inputs.pageLimit(params, "limit", EVENT_PAGE_SIZE);
    const page = this.#runs.events(runId, after, limit + 1);
    return { events: page.slice(0, limit), hasMore: page.length > limit };
  }

  async #retry(raw: unknown): Promise<{ run: RunRecord }> {
    const params = inputs.object(raw);
    const runId = inputs.text(params, "runId");
    const original = this.#runs.get(runId);
    if (original === undefined) throw noRun(runId);
    if (!isTerminal(original.state)) {
      throw new AiregError(`Run ${quoted(runId)} has not finished, so it cannot be retried yet.`, {
        code: ErrorCode.Conflict,
        hint: `Follow it with \`aireg job runs ${runId} --follow\`.`,
      });
    }
    if (original.jobId === undefined) {
      throw new AiregError(
        `Run ${quoted(runId)} belongs to no job, so there is nothing to run again.`,
        { code: ErrorCode.Conflict, hint: "Run the command that started it again." },
      );
    }
    if (original.state === "succeeded") {
      throw new AiregError(`Run ${quoted(runId)} succeeded, so there is nothing to retry.`, {
        code: ErrorCode.Conflict,
        hint: `Run \`aireg job start ${original.jobId}\` to run its job again.`,
      });
    }
    // A plain new run would hold the same items again, so retrying is how a person lets them move.
    const held = this.#runs
      .notableEvents(runId)
      .some((event) => event.errorCode === RunErrorCode.Flapping);
    if (!original.retryable && !held) {
      throw new AiregError(
        `Run ${quoted(runId)} cannot be retried, because running it again would end the same way.`,
        {
          code: ErrorCode.Conflict,
          hint: `Run \`aireg job runs ${runId}\` to see how it ended.`,
        },
      );
    }
    return {
      run: await this.#runner.start(original.jobId, original.mode, "manual", { retryHeld: held }),
    };
  }

  async #cancel(raw: unknown): Promise<{ run: RunRecord }> {
    const runId = inputs.text(inputs.object(raw), "runId");
    const run = this.#runner.cancel(runId);
    if (run === undefined) throw noRun(runId);
    return { run };
  }

  #emit(event: RunEvent): void {
    this.#server.broadcast("run.event", event);
  }

  #daemonInfo(): DaemonInfo {
    return {
      instanceId: this.#instanceId,
      startedAtMs: this.#startedAtMs,
      serverNowMs: Date.now(),
      ...(this.#closing === undefined ? {} : { stopping: true as const }),
    };
  }

  #busy(): boolean {
    return ACTIVE_RUN_STATES.some((state) => this.#runs.list({ state, limit: 1 }).length > 0);
  }

  async #applyMinUpdate(): Promise<"skip" | "replace"> {
    const hooks = this.#replaceHooks();
    if ((await applyDaemonCliUpdate(hooks)) === "replace") return "replace";
    return applyDaemonAdapterUpdate({
      ...hooks,
      update: (env) =>
        updateAdapters(env, {
          onFailure: (adapter, error) =>
            this.#log.warn("adapter update failed", { adapter, error }),
        }),
    });
  }

  async #drain(): Promise<() => void> {
    const resume = this.#scheduler.hold();
    const deadline = Date.now() + DRAIN_MS;
    while (this.#busy() && this.#closing === undefined && Date.now() < deadline)
      await sleep(DRAIN_POLL_MS);
    return resume;
  }

  #replaceHooks() {
    return {
      // So the floor and follow checks never both replace.
      stopping: () => this.#closing !== undefined,
      drain: () => this.#drain(),
      close: () => this.close(),
      start: startDaemon,
      ...(supervised()
        ? {
            restart: async () => {
              this.#exitCode = RESTART_EXIT_CODE;
              await this.close();
            },
          }
        : {}),
    };
  }

  async #finish(): Promise<void> {
    // Unbind last, or a replacement could abandon the rows this process is still finishing.
    clearInterval(this.#homeWatch);
    clearTimeout(this.#convert);
    this.#minUpdate.stop();
    this.#follow.stop();
    this.#sweep.stop();
    this.#scheduler.stop();
    this.#server.drain();
    await this.#runner.stop();
    this.#runs.close();
    await this.#server.close();
    // Only once unbound: a live pid keeps a replacement out while the socket is ours.
    await releaseDaemonPid(process.pid);
  }
}

export async function runDaemon(version: string): Promise<number> {
  // A service manager, or Explorer through the Run key, starts the daemon without
  // `daemonEnv`, so it drops what it inherited before any job can read it.
  removeTokens();
  const log = openDaemonLog(version);
  installCrashHandlers(log.logger, log.close);
  log.logger.info("daemon starting", { version });

  const runtime = await DaemonRuntime.open(version, log.logger);
  try {
    await runtime.listen();
  } catch (error) {
    await runtime.close();
    // A supervisor restarts a non-zero exit, so a redundant process has to look like success.
    if (error instanceof DaemonAlreadyRunningError) {
      log.logger.info("daemon already running, exiting");
      log.close();
      return 0;
    }
    log.logger.error("daemon failed to listen", { error });
    log.close();
    throw error;
  }
  log.logger.info("daemon listening");
  // Best effort: a definition still running the shim moves to the binary at its next start.
  void refreshAutostart()
    .then((moved) => moved && log.logger.info("autostart now runs the binary directly"))
    .catch((error: unknown) => log.logger.warn("autostart refresh failed", { error }));

  const reason = await new Promise<string>((resolve) => {
    process.once("SIGINT", () => resolve("SIGINT"));
    process.once("SIGTERM", () => resolve("SIGTERM"));
    runtime.onceStopped(() => resolve("stopped"));
  });
  await runtime.close();
  log.logger.info("daemon stopped", { reason, exitCode: runtime.exitCode });
  log.close();
  return runtime.exitCode;
}

/**
 * A sync someone runs uses their `AIREG_TOKEN_<NAME>` for the registry it syncs; the
 * daemon's own environment holds none, so a job it runs later cannot reach it.
 */
function withSuppliedToken<T>(params: Fields, work: () => Promise<T>): Promise<T> {
  const token = inputs.optionalText(params, "token");
  if (token === undefined) return work();
  return withRegistryTokens({ [tokenVariable(inputs.text(params, "registry"))]: token }, work);
}
