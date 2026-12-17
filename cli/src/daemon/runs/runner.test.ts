import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { Account } from "#core/config/model.ts";
import { emptyLock, formatLock, LOCK_VERSION } from "#core/lock.ts";
import { roots, userScopeDir } from "#core/store/paths.ts";
import type { ExecuteSyncOptions } from "#engine/sync/execute.ts";
import { jobOfWork, type ScopeWork } from "#engine/sync/work.ts";
import { homeTest as test } from "#test/kit/fixtures.ts";
import { dueAt, withLockDigests } from "./failure.ts";
import { SyncRunner } from "./runner.ts";
import { SqliteRunStore } from "./store.ts";

const sync = vi.hoisted(() => ({
  waiting: [] as (() => void)[],
  calls: 0,
  changed: 0,
  /** Stands in for the work a run does, before it waits to be released. */
  work: undefined as ((options: ExecuteSyncOptions) => Promise<void>) | undefined,
  release() {
    for (const resolve of this.waiting.splice(0)) resolve();
  },
}));

vi.mock("#engine/sync/execute.ts", () => ({
  executeSync: async (options: ExecuteSyncOptions) => {
    sync.calls += 1;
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

    const history = withLockDigests(store, store.list({ accountId: account.id }));
    const settled = history[0]?.finishedAtMs as number;
    const every = job.target.job.schedule.every * 1_000;
    // Steady, so only the cycle can stretch the wait, not the quiet backoff.
    expect(dueAt(job.target.job, history, true, settled) - settled).toBe(2 * every);
  });

  test("records no state for a run that changed nothing itself", async () => {
    const job = oneOff(userScopeDir());
    for (const text of [ONE, TWO, ONE]) await runLeaving(job, text);

    const history = withLockDigests(store, store.list({ accountId: account.id }));
    const settled = history[0]?.finishedAtMs as number;
    const every = job.target.job.schedule.every * 1_000;
    // Steady, so the quiet backoff does not hide whether these runs read as a cycle.
    expect(dueAt(job.target.job, history, true, settled) - settled).toBe(every);
  });
});
