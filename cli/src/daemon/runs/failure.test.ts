import { describe, expect, test } from "vitest";
import { EMPTY_RUN_COUNTS, type RunRecord } from "#core/run/model.ts";
import { dueAt, type PastRun } from "./failure.ts";

const WATCH = { schedule: { every: 60, enabled: true } } as Parameters<typeof dueAt>[0];

function run(over: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run",
    jobId: "job_1",
    accountId: "acc_1",
    configRevision: 1,
    mode: "sync",
    trigger: "schedule",
    state: "succeeded",
    step: "pull",
    requestedAtMs: 0,
    startedAtMs: 0,
    deadlineAtMs: 0,
    finishedAtMs: 0,
    counts: EMPTY_RUN_COUNTS,
    errorCode: undefined,
    retryable: false,
    ...over,
  };
}

function repeatedHistory(count: number): RunRecord[] {
  return Array.from({ length: count + 1 }, (_, index) => run({ id: `run_${index}` }));
}

describe("dueAt", () => {
  test("waits the plain interval the first time and doubles per repeat", () => {
    expect(dueAt(WATCH, repeatedHistory(0))).toBe(60_000);
    expect(dueAt(WATCH, repeatedHistory(1))).toBe(120_000);
    expect(dueAt(WATCH, repeatedHistory(4))).toBe(960_000);
  });

  test("never leaves a job alone past the ceiling", () => {
    expect(dueAt(WATCH, repeatedHistory(40))).toBe(30 * 60_000);
  });
});

/** Newest first, as the store lists them: each run changed one item and left the lock there. */
function lockHistory(digests: readonly string[]): PastRun[] {
  return digests.map((lockDigest, index) => ({
    ...run({ id: `run_${index}`, counts: { ...EMPTY_RUN_COUNTS, examined: 1, changed: 1 } }),
    lockDigest,
  }));
}

describe("dueAt for a job that keeps changing its lock", () => {
  test("backs off a job flipping between two states, though every run changed something", () => {
    expect(dueAt(WATCH, lockHistory(["a", "b", "a"]))).toBe(120_000);
    expect(dueAt(WATCH, lockHistory(["b", "a", "b", "a"]))).toBe(240_000);
    expect(dueAt(WATCH, lockHistory(["a", "b", "a", "b", "a", "b", "a", "b"]))).toBe(30 * 60_000);
  });

  test("backs off a longer cycle too", () => {
    expect(dueAt(WATCH, lockHistory(["a", "c", "b", "a", "c", "b"]))).toBe(480_000);
  });

  test("keeps the plain interval while each run reaches a new state", () => {
    expect(dueAt(WATCH, lockHistory(["d", "c", "b", "a"]))).toBe(60_000);
  });

  test("keeps the plain interval for a job whose changes never touch the lock", () => {
    expect(dueAt(WATCH, lockHistory(["a", "a", "a", "a"]))).toBe(60_000);
  });

  test("keeps the plain interval with a quiet run between two that left the same lock", () => {
    const [latest, , oldest] = lockHistory(["a", "b", "a"]);
    const quiet = run({ id: "run_quiet", counts: { ...EMPTY_RUN_COUNTS, examined: 1 } });
    expect(dueAt(WATCH, [latest as PastRun, quiet, oldest as PastRun])).toBe(60_000);
  });

  test("keeps the plain interval once the job leaves the cycle", () => {
    expect(dueAt(WATCH, lockHistory(["c", "a", "b", "a", "b"]))).toBe(60_000);
  });

  test("counts across a run that was interrupted", () => {
    const history = lockHistory(["a", "b", "a", "b", "a"]);
    history.splice(1, 0, run({ id: "run_canceled", state: "canceled" }));
    expect(dueAt(WATCH, history)).toBe(480_000);
  });

  test("starts again after an edit to the job", () => {
    const history = lockHistory(["a", "b", "a", "b"]);
    history[0] = { ...(history[0] as PastRun), configRevision: 2 };
    expect(dueAt(WATCH, history)).toBe(60_000);
  });

  test("starts again after a run a person asked for", () => {
    const history = lockHistory(["a", "b", "a", "b"]);
    history[0] = { ...(history[0] as PastRun), trigger: "manual" };
    expect(dueAt(WATCH, history)).toBe(60_000);
  });

  test("backs off a steady job that is going round", () => {
    expect(dueAt(WATCH, lockHistory(["b", "a", "b", "a"]), true)).toBe(240_000);
    expect(dueAt(WATCH, lockHistory(["d", "c", "b", "a"]), true)).toBe(60_000);
  });
});
