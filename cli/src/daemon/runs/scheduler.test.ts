import { describe, expect, vi } from "vitest";
import type { Job, RegistryConfig } from "#core/config/model.ts";
import { writeConfig } from "#core/config/repository.ts";
import { EMPTY_RUN_COUNTS, isActive, type RunRecord } from "#core/run/model.ts";
import type { RunStore } from "#core/run/store.ts";
import { test } from "#test/kit/fixtures.ts";
import type { RunScheduling, SchedulingStore } from "./failure.ts";
import type { SyncRunner } from "./runner.ts";
import { JobScheduler } from "./scheduler.ts";

function job(id: string, root: string, enabled = true): Job {
  return {
    id,
    account: "acc_demo",
    schedule: { every: 300, enabled },
    steps: [{ name: "pull", kind: "pull", needs: [], root, select: [], policy: "on", extra: {} }],
  };
}

function config(jobs: Job[], paused = false): RegistryConfig {
  return {
    schemaVersion: 1,
    revision: 0,
    paused,
    telemetry: true,
    defaults: {},
    adapters: {},
    accounts: [{ id: "acc_demo", registry: "personal" }],
    jobs,
    hooks: [],
  };
}

function storeReturning(
  runs: Record<string, RunRecord[]>,
  active: readonly RunRecord[] = [],
  scheduling: ReadonlyMap<string, RunScheduling> = new Map(),
): RunStore & SchedulingStore {
  return {
    list: ({ jobId, state }: { jobId?: string; state?: string }) => {
      if (jobId !== undefined) return runs[jobId] ?? [];
      return active.filter((run) => run.state === state);
    },
    forgetJobs: () => 0,
    scheduling: () => scheduling,
  } as unknown as RunStore & SchedulingStore;
}

/** The job's one earlier run, finished at `finishedAtMs`. */
function finishedRun(jobId: string, finishedAtMs: number): RunRecord {
  return {
    id: `run_${jobId}`,
    jobId,
    accountId: "acc_demo",
    configRevision: 0,
    mode: "sync",
    trigger: "schedule",
    state: "succeeded",
    step: undefined,
    requestedAtMs: finishedAtMs,
    startedAtMs: finishedAtMs,
    deadlineAtMs: finishedAtMs,
    finishedAtMs,
    counts: EMPTY_RUN_COUNTS,
    errorCode: undefined,
    retryable: false,
  };
}

describe("JobScheduler", () => {
  test("starts an enabled job on startup and passes over a disabled one", async ({ home }) => {
    await writeConfig(
      config([job("watch_off", home.aireg, false), job("watch_on", home.aireg)]),
      0,
    );
    const start = vi.fn(async () => ({}) as RunRecord);
    const scheduler = new JobScheduler(storeReturning({}), { start } as unknown as SyncRunner);

    scheduler.start();
    try {
      await vi.waitFor(() => expect(start).toHaveBeenCalled());
    } finally {
      scheduler.stop();
    }

    expect(start.mock.calls).toEqual([["watch_on", "sync", "startup"]]);
  });

  test("backs a failing job off instead of retrying it every tick", async ({ home }) => {
    await writeConfig(config([job("watch_a", home.aireg)]), 0);
    const start = vi.fn(async () => {
      throw new Error("Job account not found");
    });
    const scheduler = new JobScheduler(storeReturning({}), { start } as unknown as SyncRunner);

    // Without a deferral each tick retries: a 1 Hz hot loop.
    await scheduler.tick();
    await scheduler.tick();

    expect(start.mock.calls.length).toBe(1);
  });

  test("skips a job whose next run is not yet due", async ({ home }) => {
    await writeConfig(config([job("watch_a", home.aireg)]), 0);
    const start = vi.fn(async () => ({}) as RunRecord);
    const store = storeReturning({
      watch_a: [
        {
          id: "run_1",
          jobId: "watch_a",
          accountId: "acc_demo",
          configRevision: 0,
          mode: "sync",
          trigger: "schedule",
          state: "succeeded",
          step: "pull",
          requestedAtMs: Date.now(),
          startedAtMs: Date.now(),
          deadlineAtMs: Date.now() + 60_000,
          finishedAtMs: Date.now(),
          counts: EMPTY_RUN_COUNTS,
          errorCode: undefined,
          retryable: false,
        },
      ],
    });

    await new JobScheduler(store, { start } as unknown as SyncRunner).tick();

    expect(start).not.toHaveBeenCalled();
  });

  test("holds a job whose runs keep putting its lock back, then runs it", async ({ home }) => {
    await writeConfig(config([job("watch_a", home.aireg)]), 0);
    const start = vi.fn(async () => ({}) as RunRecord);
    // Three runs a minute apart, each changing an item, leaving the lock a, b, a.
    const history = (lastFinishedAtMs: number) =>
      [0, 1, 2].map((index) => ({
        ...finishedRun("watch_a", lastFinishedAtMs - index * 60_000),
        id: `run_${index}`,
        counts: { ...EMPTY_RUN_COUNTS, examined: 1, changed: 1 },
      }));
    const digests = new Map([
      ["run_0", { lockDigest: "a" }],
      ["run_1", { lockDigest: "b" }],
      ["run_2", { lockDigest: "a" }],
    ]);

    // Past its 300 s interval, short of twice that.
    const held = storeReturning({ watch_a: history(Date.now() - 400_000) }, [], digests);
    await new JobScheduler(held, { start } as unknown as SyncRunner).tick();
    expect(start).not.toHaveBeenCalled();

    const due = storeReturning({ watch_a: history(Date.now() - 700_000) }, [], digests);
    await new JobScheduler(due, { start } as unknown as SyncRunner).tick();
    expect(start).toHaveBeenCalledTimes(1);
  });

  test("skips a job whose run is still active", async ({ home }) => {
    await writeConfig(config([job("watch_a", home.aireg)]), 0);
    const start = vi.fn(async () => ({}) as RunRecord);
    const store = storeReturning({
      watch_a: [{ id: "run_1", state: "running" } as RunRecord],
    });

    await new JobScheduler(store, { start } as unknown as SyncRunner).tick();

    expect(start).not.toHaveBeenCalled();
  });

  describe("a watched change", () => {
    /** The job's run `state`, started at `startedAtMs` and, unless active, finished a moment later. */
    function ran(
      jobId: string,
      state: RunRecord["state"],
      startedAtMs: number,
      more: Partial<RunRecord> = {},
    ): RunRecord {
      return {
        ...finishedRun(jobId, startedAtMs + 1),
        state,
        startedAtMs,
        finishedAtMs: isActive(state) ? undefined : startedAtMs + 1,
        ...more,
      };
    }
    const noWatch = { folders: async () => [] };
    const schedulerOver = (store: RunStore & SchedulingStore, start: SyncRunner["start"]) =>
      new JobScheduler(store, { start } as unknown as SyncRunner, undefined, undefined, noWatch);
    const started = (id = "run_started") => vi.fn(async () => ({ id }) as RunRecord);

    test("starts a job its schedule would not yet start", async ({ home }) => {
      await writeConfig(config([job("watch_a", home.aireg)]), 0);
      const start = started();
      const store = storeReturning({ watch_a: [ran("watch_a", "succeeded", Date.now() - 10_000)] });
      const scheduler = schedulerOver(store, start);

      await scheduler.tick();
      expect(start).not.toHaveBeenCalled();
      scheduler.watched("watch_a");
      await scheduler.tick();
      expect(start.mock.calls).toEqual([["watch_a", "sync", "watch"]]);
    });

    test("during a run starts one more after it, only if it came after the run began", async ({
      home,
    }) => {
      await writeConfig(config([job("watch_a", home.aireg), job("watch_b", home.aireg)]), 0);
      const start = started();
      const now = Date.now();
      const runs = {
        watch_a: [ran("watch_a", "running", now - 5_000)],
        watch_b: [ran("watch_b", "running", now - 5_000)],
      };
      const scheduler = schedulerOver(storeReturning(runs), start);
      // Before either run was seen to begin, so that run reads it.
      scheduler.watched("watch_b", performance.now() - 6_000);
      await scheduler.tick();
      // Twice for one job: still one run.
      scheduler.watched("watch_a");
      scheduler.watched("watch_a");
      await scheduler.tick();
      expect(start).not.toHaveBeenCalled();

      runs.watch_a = [ran("watch_a", "succeeded", now - 5_000)];
      runs.watch_b = [ran("watch_b", "succeeded", now - 5_000)];
      await scheduler.tick();
      await scheduler.tick();
      expect(start.mock.calls).toEqual([["watch_a", "sync", "watch"]]);
    });

    test("waits while the server asked the job to, then runs it once", async ({ home }) => {
      await writeConfig(config([job("watch_a", home.aireg)]), 0);
      const start = started();
      // Due again on its 300 s schedule, but the registry asked it to wait ten minutes.
      const last = ran("watch_a", "failed", Date.now() - 400_000);
      const pause = new Map([[last.id, { notBeforeMs: Date.now() + 600_000 }]]);
      const scheduler = schedulerOver(storeReturning({ watch_a: [last] }, [], pause), start);

      await scheduler.tick();
      scheduler.watched("watch_a");
      await scheduler.tick();
      scheduler.watched("watch_a");
      await scheduler.tick();
      expect(start).not.toHaveBeenCalled();

      pause.set(last.id, { notBeforeMs: Date.now() - 1 });
      await scheduler.tick();
      expect(start.mock.calls).toEqual([["watch_a", "sync", "schedule"]]);
    });

    /** A watched run that changed nothing, finished at `finishedAtMs`. */
    const idleRun = (id: string, finishedAtMs: number) =>
      ran("watch_a", "succeeded", finishedAtMs - 1, { id, trigger: "watch" });
    const numbered = () => {
      let count = 0;
      return vi.fn(async () => {
        count += 1;
        return { id: `run_${count}` } as RunRecord;
      });
    };

    test("spaces out a job whose runs keep starting it again as they finish", async ({ home }) => {
      await writeConfig(config([job("watch_a", home.aireg)]), 0);
      const start = numbered();
      // Not yet due on its 300 s schedule, so every start here is a watched one.
      const earlier = ran("watch_a", "succeeded", Date.now() - 200_000, { id: "run_0" });
      const recent = { watch_a: [earlier] };
      const scheduler = schedulerOver(storeReturning(recent), start);
      const change = async () => {
        await scheduler.tick();
        scheduler.watched("watch_a");
        await scheduler.tick();
      };

      await change();
      // Each run writes into the folder it watches, so a change follows it at once.
      for (const id of ["run_1", "run_2", "run_3"]) {
        recent.watch_a = [idleRun(id, Date.now()), ...recent.watch_a];
        await change();
      }

      // Two idle runs that started themselves, then the next waits.
      expect(start.mock.calls).toEqual(Array(3).fill(["watch_a", "sync", "watch"]));
    });
  });
});
