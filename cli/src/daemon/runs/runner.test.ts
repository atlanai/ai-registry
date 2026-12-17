import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { AdapterError } from "#adapter/errors.ts";
import type { SourceContext } from "#adapter/index.ts";
import { hostServices } from "#core/adapter/connect.ts";
import type { Account } from "#core/config/model.ts";
import { emptyLock, formatLock, LOCK_VERSION } from "#core/lock.ts";
import { roots, userScopeDir } from "#core/store/paths.ts";
import type { ExecuteSyncOptions } from "#engine/sync/execute.ts";
import { jobOfWork, type ScopeWork } from "#engine/sync/work.ts";
import { homeTest as test } from "#test/kit/fixtures.ts";
import { dueAt, withScheduling } from "./failure.ts";
import { SyncRunner } from "./runner.ts";
import { SqliteRunStore } from "./store.ts";

const sync = vi.hoisted(() => ({
  waiting: [] as (() => void)[],
  calls: 0,
  changed: 0,
  /** Stands in for the work a run does, before it waits to be released. */
  work: undefined as ((options: ExecuteSyncOptions) => Promise<void>) | undefined,
  connected: [] as Pick<SourceContext, "run">[],
  release() {
    for (const resolve of this.waiting.splice(0)) resolve();
  },
}));

vi.mock("#engine/sync/execute.ts", () => ({
  executeSync: async (options: ExecuteSyncOptions) => {
    sync.calls += 1;
    sync.connected.push(hostServices("demo"));
    await sync.work?.(options);
    await new Promise<void>((resolve) => sync.waiting.push(resolve));
    return {
      counts: { examined: 0, changed: sync.changed, skipped: 0, attention: 0, failed: 0 },
      state: "succeeded",
    };
  },
}));

const account: Account = { id: "acc_anonymous_shop", registry: "shop" };

function oneOff(root = "/project") {
  const work: ScopeWork = {
    id: `job_foreground_${Math.random()}`,
    root,
    scope: "project",
    account: account.id,
    policy: { pull: "on", publish: "on", delete: "on" },
    steps: [],
  };
  return { id: work.id, target: { job: jobOfWork(work), account } };
}

let store: SqliteRunStore;
let runner: SyncRunner;

beforeEach(async () => {
  store = await SqliteRunStore.open(":memory:");
  runner = new SyncRunner(store, () => {});
  sync.calls = 0;
  sync.changed = 0;
  sync.work = undefined;
  sync.connected = [];
});

afterEach(async () => {
  vi.useRealTimers();
  sync.release();
  await runner.stop();
  store.close();
});

describe("one-off sync runs", () => {
  test("joins the run already doing the same request rather than starting another", async () => {
    const first = oneOff();
    const second = oneOff();
    const a = await runner.start(first.id, "sync", "manual", { ephemeral: first.target });
    const b = await runner.start(second.id, "sync", "manual", { ephemeral: second.target });

    expect(b.id).toBe(a.id);
    await vi.waitFor(() => expect(sync.calls).toBe(1));
  });
});

describe("a run whose work ignores its abort", () => {
  // The mocked sync never looks at its signal.
  test("is settled as timed out a grace period after its deadline, and frees its job", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const first = oneOff();
    const run = await runner.start(first.id, "sync", "manual", { ephemeral: first.target });
    await vi.waitFor(() => expect(sync.calls).toBe(1));

    await vi.advanceTimersByTimeAsync(30 * 60 * 1_000);
    expect(store.get(run.id)?.state).toBe("running");
    await vi.advanceTimersByTimeAsync(30 * 1_000);
    expect(store.get(run.id)).toMatchObject({ state: "timed_out", errorCode: "run_timed_out" });

    const again = oneOff();
    const next = await runner.start(again.id, "sync", "manual", { ephemeral: again.target });
    expect(next.id).not.toBe(run.id);
  });
});

const ONE = formatLock(emptyLock());
const TWO = formatLock({
  version: LOCK_VERSION,
  registries: {
    kit: { location: "acme/kit", adapter: "git", key: "sha256:kit", config: {}, revision: "a" },
  },
  artifacts: {},
});

/** Runs `job` once on schedule, its sync leaving `text` as the scope's lock. */
async function runLeaving(job: ReturnType<typeof oneOff>, text: string) {
  const lock = roots("user", userScopeDir()).lock;
  await mkdir(dirname(lock), { recursive: true });
  sync.work = async () => writeFile(lock, text);
  const run = await runner.start(job.id, "sync", "schedule", { ephemeral: job.target });
  await vi.waitFor(() => expect(sync.waiting).toHaveLength(1));
  sync.release();
  await vi.waitFor(() => expect(store.get(run.id)?.state).toBe("succeeded"));
}

describe("a scheduled job that puts its lock back as it was", () => {
  test("waits longer than its interval, though every run changed something", async () => {
    const job = oneOff(userScopeDir());
    sync.changed = 1;
    for (const text of [ONE, TWO, ONE]) await runLeaving(job, text);

    const history = withScheduling(store, store.list({ accountId: account.id }));
    const settled = history[0]?.finishedAtMs as number;
    const every = job.target.job.schedule.every * 1_000;
    // Steady, so only the cycle can stretch the wait, not the quiet backoff.
    expect(dueAt(job.target.job, history, true, settled) - settled).toBe(2 * every);
  });

  test("records no state for a run that changed nothing itself", async () => {
    const job = oneOff(userScopeDir());
    for (const text of [ONE, TWO, ONE]) await runLeaving(job, text);

    const history = withScheduling(store, store.list({ accountId: account.id }));
    const settled = history[0]?.finishedAtMs as number;
    const every = job.target.job.schedule.every * 1_000;
    // Steady, so the quiet backoff does not hide whether these runs read as a cycle.
    expect(dueAt(job.target.job, history, true, settled) - settled).toBe(every);
  });
});

describe("what a run tells the sources it connects", () => {
  test("names a run's trigger, steps and trace id", async () => {
    const first = oneOff();
    const run = await runner.start(first.id, "sync", "schedule", { ephemeral: first.target });
    await vi.waitFor(() => expect(sync.connected).toHaveLength(1));

    const named = sync.connected[0]?.run;
    expect(named).toMatchObject({ trigger: "schedule", steps: ["pull", "publish", "prune"] });
    const uuid = /^(.{8})(.{4})(.{4})(.{4})(.{12})$/.exec(named?.traceId ?? "")?.slice(1);
    expect(named?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(`run_${uuid?.join("-")}`).toBe(run.id);
  });

  test("names a composite's leaf kinds once each", async () => {
    const first = oneOff();
    const artifacts = (name: string, root: string) => ({
      name,
      kind: "artifacts",
      needs: [],
      root,
      select: [],
      policy: "on" as const,
      extra: {},
    });
    const job = { ...first.target.job, steps: [artifacts("a", "/a"), artifacts("b", "/b")] };
    await runner.start(first.id, "sync", "manual", { ephemeral: { ...first.target, job } });
    await vi.waitFor(() => expect(sync.connected).toHaveLength(1));

    expect(sync.connected[0]?.run?.steps).toEqual(["pull", "publish", "prune"]);
  });

  test("names nothing to the caller that started the run", async () => {
    const first = oneOff();
    await runner.start(first.id, "sync", "schedule", { ephemeral: first.target });
    expect(hostServices("demo").run).toBeUndefined();
    await vi.waitFor(() => expect(sync.connected).toHaveLength(1));
    expect(hostServices("demo").run).toBeUndefined();
  });
});

describe("a run the registry turns away with a wait", () => {
  test("holds its job back for that long, plus up to a fifth", async () => {
    const job = oneOff(userScopeDir());
    sync.work = async () => {
      throw new AdapterError("demo", "unavailable", "Too many requests.", {
        retryAfterMs: 1_800_000,
      });
    };
    const run = await runner.start(job.id, "sync", "schedule", { ephemeral: job.target });
    await vi.waitFor(() => expect(store.get(run.id)?.state).toBe("failed"));

    const history = withScheduling(store, store.list({ accountId: account.id }));
    const finished = history[0]?.finishedAtMs as number;
    const paused = dueAt(job.target.job, history, false, finished) - finished;
    expect(paused).toBeGreaterThanOrEqual(1_800_000);
    expect(paused).toBeLessThanOrEqual(2_160_000);
    expect(history[0]?.errorCode).toBe("adapter_unavailable");
  });
});
