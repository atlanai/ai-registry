import { describe, expect, onTestFinished, vi } from "vitest";
import type { Job, RegistryConfig } from "#core/config/model.ts";
import { writeConfig } from "#core/config/repository.ts";
import { EMPTY_RUN_COUNTS, isActive, type RunRecord } from "#core/run/model.ts";
import type { RunStore } from "#core/run/store.ts";
import { test } from "#test/kit/fixtures.ts";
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
): RunStore {
  return {
    list: ({ jobId, state }: { jobId?: string; state?: string }) => {
      if (jobId !== undefined) return runs[jobId] ?? [];
      return active.filter((run) => run.state === state);
    },
    forgetJobs: () => 0,
  } as unknown as RunStore;
}

/** A run still going, of another job, started by `trigger`. */
function activeRun(index: number, trigger: RunRecord["trigger"]): RunRecord {
  return { id: `run_${index}`, jobId: `other_${index}`, trigger, state: "running" } as RunRecord;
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

  test("schedules nothing while paused", async ({ home }) => {
    await writeConfig(config([job("watch_on", home.aireg)], true), 0);
    const start = vi.fn(async () => ({}) as RunRecord);

    await new JobScheduler(storeReturning({}), { start } as unknown as SyncRunner).tick();

    expect(start).not.toHaveBeenCalled();
  });

  test("starts nothing while held, as an update drains, and resumes once released", async ({
    home,
  }) => {
    await writeConfig(config([job("watch_on", home.aireg)]), 0);
    const start = vi.fn(async () => ({}) as RunRecord);
    const scheduler = new JobScheduler(storeReturning({}), { start } as unknown as SyncRunner);
    const release = scheduler.hold();
    await scheduler.tick();
    expect(start).not.toHaveBeenCalled();
    release();
    release();
    await scheduler.tick();
    expect(start.mock.calls).toEqual([["watch_on", "sync", "startup"]]);
  });

  test("considers every job even when an earlier one cannot start", async ({ home }) => {
    await writeConfig(config([job("watch_a", home.aireg), job("watch_b", home.aireg)]), 0);
    const started: string[] = [];
    const runner = {
      start: vi.fn(async (jobId: string) => {
        if (jobId === "watch_a") throw new Error("Another job is already syncing this scope");
        started.push(jobId);
        return {} as RunRecord;
      }),
    } as unknown as SyncRunner;

    await new JobScheduler(storeReturning({}), runner).tick();

    expect(started).toEqual(["watch_b"]);
  });

  test("holds a due job back while four scheduled runs are going", async ({ home }) => {
    await writeConfig(config([job("watch_a", home.aireg)]), 0);
    const start = vi.fn(async () => ({}) as RunRecord);
    const busy = [0, 1, 2, 3].map((index) => activeRun(index, "schedule"));

    await new JobScheduler(storeReturning({}, busy), { start } as unknown as SyncRunner).tick();

    expect(start).not.toHaveBeenCalled();
  });

  test("does not hold a job back for runs a person started", async ({ home }) => {
    await writeConfig(config([job("watch_a", home.aireg)]), 0);
    const start = vi.fn(async () => ({}) as RunRecord);
    const busy = [0, 1, 2, 3].map((index) => activeRun(index, "manual"));

    await new JobScheduler(storeReturning({}, busy), { start } as unknown as SyncRunner).tick();

    expect(start.mock.calls).toEqual([["watch_a", "sync", "startup"]]);
  });

  test("starts the job that has waited longest first", async ({ home }) => {
    await writeConfig(config([job("watch_recent", home.aireg), job("watch_late", home.aireg)]), 0);
    const start = vi.fn(async () => ({}) as RunRecord);
    // Both are past their 300 s interval; watch_late by an hour more.
    const now = Date.now();
    const store = storeReturning({
      watch_recent: [finishedRun("watch_recent", now - 301_000)],
      watch_late: [finishedRun("watch_late", now - 301_000 - 3_600_000)],
    });

    await new JobScheduler(store, { start } as unknown as SyncRunner).tick();

    expect(start.mock.calls).toEqual([["watch_late", "sync", "schedule"]]);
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

  test("skips a job whose run is still active", async ({ home }) => {
    await writeConfig(config([job("watch_a", home.aireg)]), 0);
    const start = vi.fn(async () => ({}) as RunRecord);
    const store = storeReturning({
      watch_a: [{ id: "run_1", state: "running" } as RunRecord],
    });

    await new JobScheduler(store, { start } as unknown as SyncRunner).tick();

    expect(start).not.toHaveBeenCalled();
  });

  test("runs a job whose step kind is steady on its interval, where a quiet one would wait", async ({
    home,
  }) => {
    await writeConfig(config([job("watch_a", home.aireg)]), 0);
    // Four identical runs, the last one interval ago: a quiet job backs off to 30 minutes.
    const finishedAtMs = Date.now() - 301_000;
    const quiet = Array.from({ length: 4 }, (_, index) => ({
      id: `run_${index}`,
      jobId: "watch_a",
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
    })) as RunRecord[];
    const start = vi.fn(async () => ({}) as RunRecord);
    const runner = { start } as unknown as SyncRunner;

    await new JobScheduler(storeReturning({ watch_a: quiet }), runner).tick();
    expect(start).not.toHaveBeenCalled();

    const steady = async () => new Set(["pull"]);
    await new JobScheduler(storeReturning({ watch_a: quiet }), runner, undefined, steady).tick();
    expect(start).toHaveBeenCalledOnce();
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
    const schedulerOver = (store: RunStore, start: SyncRunner["start"]) =>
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

    test("waits out a failing job's backoff, and a pause", async ({ home }) => {
      await writeConfig(config([job("watch_a", home.aireg)]), 0);
      const start = started();
      const failing = storeReturning({ watch_a: [ran("watch_a", "failed", Date.now() - 10_000)] });
      const scheduler = schedulerOver(failing, start);
      await scheduler.tick();
      scheduler.watched("watch_a");
      await scheduler.tick();
      expect(start).not.toHaveBeenCalled();

      await writeConfig(config([job("watch_a", home.aireg)], true), 1);
      const ok = storeReturning({ watch_a: [ran("watch_a", "succeeded", Date.now() - 10_000)] });
      const paused = schedulerOver(ok, start);
      await paused.tick();
      paused.watched("watch_a");
      await paused.tick();
      // Dropped while paused, so resuming does not replay it.
      await writeConfig(config([job("watch_a", home.aireg)]), 2);
      await paused.tick();
      expect(start).not.toHaveBeenCalled();
    });

    test("waits for a free slot while four scheduled runs are going, then starts", async ({
      home,
    }) => {
      await writeConfig(config([job("watch_a", home.aireg)]), 0);
      const start = started();
      const busy = [0, 1, 2, 3].map((index) => activeRun(index, "watch"));
      const runs = { watch_a: [ran("watch_a", "succeeded", Date.now() - 10_000)] };
      const scheduler = schedulerOver(storeReturning(runs, busy), start);
      await scheduler.tick();
      scheduler.watched("watch_a");
      await scheduler.tick();
      expect(start).not.toHaveBeenCalled();

      busy.pop();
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

    test("after a run started by hand while the cap was full, starts once a slot frees", async ({
      home,
    }) => {
      await writeConfig(config([job("watch_a", home.aireg)]), 0);
      const start = started();
      const busy = [0, 1, 2, 3].map((index) => activeRun(index, "schedule"));
      const begun = Date.now() - 60_000;
      const runs = { watch_a: [ran("watch_a", "running", begun, { trigger: "manual" })] };
      const scheduler = schedulerOver(storeReturning(runs, busy), start);
      // Edited after the run by hand began, while the full cap kept the scheduler from looking.
      scheduler.watched("watch_a", performance.now() - 59_000);
      await scheduler.tick();

      busy.length = 0;
      runs.watch_a = [ran("watch_a", "succeeded", begun, { trigger: "manual" })];
      await scheduler.tick();
      expect(start.mock.calls).toEqual([["watch_a", "sync", "watch"]]);
    });

    test("is read by the run it started though the clock then stepped back", async ({ home }) => {
      await writeConfig(config([job("watch_a", home.aireg)]), 0);
      const start = started("run_watched");
      const runs = { watch_a: [ran("watch_a", "succeeded", Date.now() - 10_000)] };
      const scheduler = schedulerOver(storeReturning(runs), start);
      await scheduler.tick();
      scheduler.watched("watch_a");
      // The wall clock goes back an hour: the run's times read as long before the change.
      const back = Date.now() - 3_600_000;
      vi.useFakeTimers({ toFake: ["Date"], now: back });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      await scheduler.tick();
      expect(start).toHaveBeenCalledOnce();

      runs.watch_a = [
        ran("watch_a", "succeeded", back, { id: "run_watched", trigger: "watch" }),
        ...runs.watch_a,
      ];
      await scheduler.tick();
      await scheduler.tick();
      expect(start).toHaveBeenCalledOnce();
    });

    test("is dropped with its job when the job's id changes", async ({ home }) => {
      await writeConfig(config([job("watch_old", home.aireg)]), 0);
      const start = started();
      const runs = storeReturning({
        watch_old: [ran("watch_old", "succeeded", Date.now() - 10_000)],
        watch_new: [ran("watch_new", "succeeded", Date.now() - 10_000)],
      });
      const scheduler = schedulerOver(runs, start);
      await scheduler.tick();
      scheduler.watched("watch_old");

      await writeConfig(config([job("watch_new", home.aireg)]), 1);
      await scheduler.tick();
      await writeConfig(config([job("watch_old", home.aireg)]), 2);
      await scheduler.tick();
      expect(start).not.toHaveBeenCalled();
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

    test("starts an edit at once after idle runs from changes long after each run", async ({
      home,
    }) => {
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

      // A stray file, then an install: each long after the run before it ended.
      await change();
      recent.watch_a = [idleRun("run_1", Date.now() - 120_000), earlier];
      await change();
      recent.watch_a = [idleRun("run_2", Date.now() - 1_000), ...recent.watch_a];
      await change();

      expect(start.mock.calls).toEqual(Array(3).fill(["watch_a", "sync", "watch"]));
    });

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

    test("spaces out a job whose runs rewrite the same items and start it again", async ({
      home,
    }) => {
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
      // Every run reports the same items changed, and its writes wake the watch at once.
      for (const id of ["run_1", "run_2", "run_3"]) {
        const rewrote = { ...idleRun(id, Date.now()), counts: { ...EMPTY_RUN_COUNTS, changed: 2 } };
        recent.watch_a = [rewrote, ...recent.watch_a];
        await change();
      }

      expect(start.mock.calls).toEqual(Array(3).fill(["watch_a", "sync", "watch"]));
    });
  });
});
