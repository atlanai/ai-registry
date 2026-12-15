import { describe, expect, test } from "vitest";
import { EMPTY_RUN_COUNTS, type RunRecord } from "#core/run/model.ts";
import { dueAt } from "./failure.ts";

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
