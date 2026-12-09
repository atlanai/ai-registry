import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, onTestFinished, vi } from "vitest";
import { carriedPaths, upstreamFacts } from "#core/console/runs.ts";
import { RunEventType, type RunTrigger } from "#core/run/model.ts";
import { test } from "#test/kit/fixtures.ts";
import { SqliteRunStore } from "./store.ts";
import {
  RUN_EVENTS_PER_ACCOUNT,
  RUN_EVENTS_PER_JOB,
  RUN_HISTORY_PER_JOB,
  RUN_SCHEMA,
  RUN_SCHEMA_VERSION,
  RUN_TABLES,
  WAL_SIZE_LIMIT,
} from "./store-schema.ts";

// The real budgets take tens of thousands of writes to cross, slow enough on Windows to time out.
// Pruning and trimming the log behave the same at any size.
vi.mock("./store-schema.ts", async (actual) => ({
  ...(await actual<typeof import("./store-schema.ts")>()),
  RUN_EVENTS_PER_JOB: 1_000,
  RUN_EVENTS_PER_ACCOUNT: 1_000,
  WAL_SIZE_LIMIT: 256 * 1024,
}));

/** One run of `items` settled events, created, run and finished in order. */
function fill(
  store: SqliteRunStore,
  id: string,
  at: number,
  items: number,
  jobId: string | undefined,
): void {
  store.create({
    id,
    ...(jobId === undefined ? {} : { jobId }),
    accountId: "acc_1",
    configRevision: 1,
    mode: "sync",
    trigger: jobId === undefined ? "manual" : "schedule",
    requestedAtMs: at,
    deadlineAtMs: 60_000,
  });
  store.start(id, "pulling", at);
  for (let item = 0; item < items; item += 1) {
    store.progress(id, "pull", {
      occurredAtMs: at,
      eventType: RunEventType.ItemSettled,
      step: "pull",
      artifact: `artifacts/team/skill/a-long-enough-name-${item}`,
      outcome: "unchanged",
      data: { path: `/a/path/long/enough/to/fill/pages/${item}` },
    });
  }
  store.finish(id, { state: "succeeded", finishedAtMs: at + 1 });
}

function pragma(path: string, name: string): number {
  const database = new DatabaseSync(path);
  try {
    return Number((database.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[name]);
  } finally {
    database.close();
  }
}

describe("SQLite run store", () => {
  test("commits run state and its ordered event stream together", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    store.create({
      id: "run_1",
      jobId: "job_1",
      accountId: "acc_1",
      configRevision: 1,
      mode: "sync",
      trigger: "manual",
      requestedAtMs: 100,
      deadlineAtMs: 1_000,
    });
    store.start("run_1", "resolving", 110);
    expect(() =>
      store.create({
        id: "run_2",
        jobId: "job_1",
        accountId: "acc_1",
        configRevision: 1,
        mode: "sync",
        trigger: "schedule",
        requestedAtMs: 115,
        deadlineAtMs: 1_000,
      }),
    ).toThrow();

    // Counts derive from item events.
    store.progress("run_1", "pull", {
      occurredAtMs: 111,
      eventType: RunEventType.ItemSettled,
      step: "pull",
      artifact: "a.txt",
      operation: "pull",
      outcome: "changed",
    });
    store.progress("run_1", "pull", {
      occurredAtMs: 112,
      eventType: RunEventType.ItemSettled,
      step: "pull",
      artifact: "b.txt",
      operation: "none",
      outcome: "skipped",
    });

    const finished = store.finish("run_1", { state: "succeeded", finishedAtMs: 120 });

    expect(finished.state).toBe("succeeded");
    expect(finished.counts).toEqual({
      examined: 2,
      changed: 1,
      skipped: 1,
      attention: 0,
      failed: 0,
    });
    expect(store.events("run_1", 0, 2)).toHaveLength(2);
    expect(store.lastEvent("run_1")?.eventType).toBe(RunEventType.Finished);
    expect(store.events("run_1").map(({ seq, eventType }) => [seq, eventType])).toEqual([
      [1, RunEventType.Queued],
      [2, RunEventType.Started],
      [3, RunEventType.ItemSettled],
      [4, RunEventType.ItemSettled],
      [5, RunEventType.Finished],
    ]);
    expect(() => store.finish("run_1", { state: "failed", finishedAtMs: 130 })).toThrow(
      "has already finished",
    );
    expect(store.abandonActive(140)).toBe(0);
    expect(
      store.events("run_1").filter(({ eventType }) => eventType === RunEventType.Finished),
    ).toHaveLength(1);
  });

  test("records an event type an extension's step names, as its hooks allow", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    store.create({
      id: "run_1",
      jobId: "job_1",
      accountId: "acc_1",
      configRevision: 1,
      mode: "sync",
      trigger: "manual",
      requestedAtMs: 100,
      deadlineAtMs: 1_000,
    });
    store.start("run_1", "export", 110);
    store.progress("run_1", "export", { occurredAtMs: 111, eventType: "trace.exported" });

    expect(store.events("run_1").map((event) => event.eventType)).toContain("trace.exported");
  });

  test("returns only the events the console reads, and they tell it everything", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    store.create({
      id: "run_1",
      jobId: "job_1",
      accountId: "acc_1",
      configRevision: 1,
      mode: "sync",
      trigger: "manual",
      requestedAtMs: 100,
      deadlineAtMs: 1_000,
    });
    store.start("run_1", "pull", 110);
    const item = (artifact: string, over: Record<string, unknown> = {}) =>
      store.progress("run_1", "pull", {
        occurredAtMs: 111,
        eventType: RunEventType.ItemSettled,
        step: "pull",
        artifact,
        operation: "none",
        outcome: "unchanged",
        ...over,
      });
    for (let index = 0; index < 50; index += 1) item(`same-${index}`);
    item("lost", { outcome: "failed", errorCode: "adapter_not_found", data: { detail: "gone" } });
    item("held", { disposition: "publish", operation: "publish", outcome: "attention" });
    item("folder", { data: { paths: [".claude/skills/folder"] } });
    item("odd", { data: { paths: "not a list" } });
    store.finish("run_1", { state: "attention", finishedAtMs: 120 });

    const all = store.events("run_1");
    const notable = store.notableEvents("run_1");
    expect(notable.map((event) => event.artifact)).toEqual(["lost", "held", "folder"]);
    expect(upstreamFacts(notable)).toEqual(upstreamFacts(all));
    const runs = (events: typeof all) => [{ job: "job", jobId: "job_1", settledAtMs: 120, events }];
    expect(carriedPaths(runs(notable))).toEqual(carriedPaths(runs(all)));
  });

  test("keeps a job's run history capped, pruning the oldest away", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    for (let index = 0; index < RUN_HISTORY_PER_JOB + 5; index += 1) {
      const id = `run_${index}`;
      store.create({
        id,
        jobId: "job_1",
        accountId: "acc_1",
        configRevision: 1,
        mode: "sync",
        trigger: "schedule",
        requestedAtMs: 1_000 + index,
        deadlineAtMs: 60_000,
      });
      store.finish(id, { state: "succeeded", finishedAtMs: 1_100 + index });
    }

    expect(store.get("run_0")).toBeUndefined();
    expect(store.get(`run_${RUN_HISTORY_PER_JOB + 4}`)).toBeDefined();
    expect(store.list({ jobId: "job_1", limit: 500 })).toHaveLength(RUN_HISTORY_PER_JOB);
    expect(store.events("run_0")).toHaveLength(0);
  });

  test("keeps a job's history inside its event budget, and always its newest run", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    const perRun = Math.ceil(RUN_EVENTS_PER_JOB / 2) + 1;
    for (const [index, id] of ["run_old", "run_mid", "run_new"].entries()) {
      store.create({
        id,
        jobId: "job_big",
        accountId: "acc_1",
        configRevision: 1,
        mode: "sync",
        trigger: "schedule",
        requestedAtMs: 1_000 + index,
        deadlineAtMs: 60_000,
      });
      store.start(id, "pulling", 1_000 + index);
      for (let item = 0; item < perRun; item += 1) {
        store.progress(id, "pull", {
          occurredAtMs: 1_000 + index,
          eventType: RunEventType.ItemSettled,
          step: "pull",
          artifact: `a${item}`,
          outcome: "unchanged",
        });
      }
      store.finish(id, { state: "succeeded", finishedAtMs: 1_100 + index });
    }
    expect(store.get("run_new")).toBeDefined();
    expect(store.get("run_mid")).toBeUndefined();
    expect(store.get("run_old")).toBeUndefined();
  });

  test("keeps one-off runs inside an event budget too, and always the newest", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    const perRun = Math.ceil(RUN_EVENTS_PER_ACCOUNT / 2) + 1;
    for (const [index, id] of ["run_old", "run_mid", "run_new"].entries()) {
      fill(store, id, 1_000 + index, perRun, undefined);
    }
    expect(store.get("run_new")).toBeDefined();
    expect(store.get("run_mid")).toBeUndefined();
    expect(store.get("run_old")).toBeUndefined();
  });

  test("never prunes a one-off run still going, nor the one finishing", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    const perRun = Math.ceil(RUN_EVENTS_PER_ACCOUNT * 0.9);
    const begin = (id: string, at: number) => {
      store.create({
        id,
        accountId: "acc_1",
        configRevision: 1,
        mode: "sync",
        trigger: "manual",
        requestedAtMs: at,
        deadlineAtMs: 60_000,
      });
      store.start(id, "pulling", at);
      for (let item = 0; item < perRun; item += 1) {
        store.progress(id, "pull", {
          occurredAtMs: at,
          eventType: RunEventType.ItemSettled,
          step: "pull",
          artifact: `a${item}`,
          outcome: "unchanged",
        });
      }
    };
    begin("run_older", 1_000);
    begin("run_newer", 2_000);
    store.finish("run_newer", { state: "succeeded", finishedAtMs: 2_100 });
    expect(store.get("run_older")?.state).toBe("running");
    store.finish("run_older", { state: "succeeded", finishedAtMs: 2_200 });
    expect(store.get("run_older")?.state).toBe("succeeded");
  });

  test("forgets a job's run history once it is no longer live", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    store.create({
      id: "run_kept",
      jobId: "job_kept",
      accountId: "acc_1",
      configRevision: 1,
      mode: "sync",
      trigger: "manual",
      requestedAtMs: 1,
      deadlineAtMs: 100,
    });
    store.create({
      id: "run_gone",
      jobId: "job_gone",
      accountId: "acc_1",
      configRevision: 1,
      mode: "sync",
      trigger: "manual",
      requestedAtMs: 2,
      deadlineAtMs: 100,
    });

    expect(store.forgetJobs(new Set(["job_kept"]))).toBe(1);
    expect(store.get("run_gone")).toBeUndefined();
    expect(store.get("run_kept")).toBeDefined();
  });
});

describe("file modes", () => {
  test.skipIf(process.platform === "win32")(
    "keeps the history owner-only, and tightens a folder left open",
    async ({ tmp }) => {
      const state = join(tmp, "state");
      await mkdir(state, { mode: 0o755 });
      await chmod(state, 0o755);
      const path = join(state, "aireg.db");
      const store = await SqliteRunStore.open(path);
      // Closed here, not in onTestFinished: that runs after the fixture removes tmp.
      try {
        store.create({
          id: "run_1",
          jobId: "job_1",
          accountId: "acc_1",
          configRevision: 1,
          mode: "sync",
          trigger: "manual",
          requestedAtMs: 100,
          deadlineAtMs: 1_000,
        });
        expect((await stat(state)).mode & 0o777).toBe(0o700);
        for (const file of [path, `${path}-wal`, `${path}-shm`]) {
          expect((await stat(file)).mode & 0o777, file).toBe(0o600);
        }
      } finally {
        store.close();
      }
    },
  );
});

describe("failed transactions", () => {
  test("reports the error that ended a transaction, not the rollback after it", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    const exec = DatabaseSync.prototype.exec;
    const full = Object.assign(new Error("database or disk is full"), {
      code: "ERR_SQLITE_ERROR",
      errcode: 13,
    });
    // SQLite rolls a transaction back by itself when the disk fills.
    const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql !== "COMMIT") return exec.call(this, sql);
      exec.call(this, "ROLLBACK");
      throw full;
    });
    onTestFinished(() => spy.mockRestore());
    expect(() =>
      store.create({
        id: "run_1",
        jobId: "job_1",
        accountId: "acc_1",
        configRevision: 1,
        mode: "sync",
        trigger: "manual",
        requestedAtMs: 100,
        deadlineAtMs: 1_000,
      }),
    ).toThrow(full);
  });
});

describe("schema versions", () => {
  test("stores an event for an MCP server, a kind added after the first layout", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    store.create({
      id: "run_1",
      jobId: "job_1",
      accountId: "acc_1",
      configRevision: 1,
      mode: "sync",
      trigger: "manual",
      requestedAtMs: 100,
      deadlineAtMs: 1_000,
    });
    store.start("run_1", "resolving", 110);
    store.progress("run_1", "pull", {
      occurredAtMs: 111,
      eventType: RunEventType.ItemSettled,
      step: "pull",
      artifact: "issue-tracker",
      kind: "mcp_server",
      operation: "pull",
      outcome: "changed",
    });
    expect(store.events("run_1").at(-1)?.kind).toBe("mcp_server");
    expect(RUN_SCHEMA_VERSION).toBe(3);
  });

  test("stores a watch run and refuses an unknown trigger", async () => {
    const store = await SqliteRunStore.open(":memory:");
    onTestFinished(() => store.close());
    store.create({
      id: "run_1",
      jobId: "job_1",
      accountId: "acc_1",
      configRevision: 1,
      mode: "sync",
      trigger: "watch",
      requestedAtMs: 100,
      deadlineAtMs: 1_000,
    });
    expect(store.get("run_1")?.trigger).toBe("watch");
    expect(() =>
      store.create({
        id: "run_2",
        accountId: "acc_1",
        configRevision: 1,
        mode: "sync",
        trigger: "typo" as RunTrigger,
        requestedAtMs: 100,
        deadlineAtMs: 1_000,
      }),
    ).toThrow(/Unknown run trigger/);
  });

  /** A history written before triggers were checked in code: its table still checks them. */
  function checkedHistory(path: string): void {
    const old = new DatabaseSync(path);
    const checked = RUN_SCHEMA.replace(
      "trigger TEXT NOT NULL,",
      "trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'schedule', 'startup')),",
    );
    expect(checked).not.toBe(RUN_SCHEMA);
    old.exec(`PRAGMA journal_mode=WAL; ${checked} PRAGMA user_version=3;`);
    old.exec(
      `INSERT INTO runs (id, job_id, account_id, config_revision, mode, trigger, state,
         requested_at_ms, deadline_at_ms, finished_at_ms)
       VALUES ('run_old', 'job_1', 'acc_1', 1, 'sync', 'schedule', 'succeeded', 100, 1000, 200);
       INSERT INTO run_events (run_id, seq, occurred_at_ms, event_type)
       VALUES ('run_old', 1, 100, 'run.queued');`,
    );
    old.close();
  }

  function runsTableOf(path: string): { sql: string; rootpage: number } {
    const database = new DatabaseSync(path);
    try {
      return database
        .prepare("SELECT sql, rootpage FROM sqlite_master WHERE type = 'table' AND name = 'runs'")
        .get() as { sql: string; rootpage: number };
    } finally {
      database.close();
    }
  }

  test("widens a history whose table checks triggers, keeping its rows and version", async ({
    tmp,
  }) => {
    const path = join(tmp, "aireg.db");
    checkedHistory(path);

    const store = await SqliteRunStore.open(path);
    try {
      expect(store.get("run_old")).toMatchObject({ trigger: "schedule", state: "succeeded" });
      expect(store.events("run_old")).toHaveLength(1);
      store.create({
        id: "run_new",
        jobId: "job_1",
        accountId: "acc_1",
        configRevision: 1,
        mode: "sync",
        trigger: "watch",
        requestedAtMs: 300,
        deadlineAtMs: 1_000,
      });
      // The one-live-run-per-job index came back with the table.
      expect(() =>
        store.create({
          id: "run_twin",
          jobId: "job_1",
          accountId: "acc_1",
          configRevision: 1,
          mode: "sync",
          trigger: "watch",
          requestedAtMs: 301,
          deadlineAtMs: 1_000,
        }),
      ).toThrow();
    } finally {
      store.close();
    }
    // Any other version makes an older aireg drop the whole history.
    expect(pragma(path, "user_version")).toBe(3);
    expect(runsTableOf(path).sql).not.toMatch(/CHECK \(trigger/);
    const reopened = new DatabaseSync(path);
    const dangling = reopened.prepare("PRAGMA foreign_key_check").all();
    reopened.close();
    expect(dangling).toEqual([]);
  });

  test("leaves a widened history alone when opened again", async ({ tmp }) => {
    const path = join(tmp, "aireg.db");
    checkedHistory(path);
    (await SqliteRunStore.open(path)).close();
    const widened = runsTableOf(path);

    (await SqliteRunStore.open(path)).close();

    expect(runsTableOf(path)).toEqual(widened);
  });

  test("is still a history an older aireg reads and writes, watch runs included", async ({
    tmp,
  }) => {
    const path = join(tmp, "aireg.db");
    checkedHistory(path);
    const store = await SqliteRunStore.open(path);
    store.create({
      id: "run_watch",
      jobId: "job_2",
      accountId: "acc_1",
      configRevision: 1,
      mode: "sync",
      trigger: "watch",
      requestedAtMs: 300,
      deadlineAtMs: 1_000,
    });
    store.close();

    // An older aireg keeps a file only at the version it knows, then writes as it always has.
    const older = new DatabaseSync(path);
    try {
      const version = (older.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version;
      expect(version).toBe(3);
      older.exec(
        `INSERT INTO runs (id, job_id, account_id, config_revision, mode, trigger, state,
           requested_at_ms, deadline_at_ms)
         VALUES ('run_older', 'job_3', 'acc_1', 1, 'sync', 'schedule', 'queued', 400, 1000);`,
      );
      const ids = older.prepare("SELECT id, trigger FROM runs ORDER BY id").all();
      expect(ids).toEqual([
        { id: "run_old", trigger: "schedule" },
        { id: "run_older", trigger: "schedule" },
        { id: "run_watch", trigger: "watch" },
      ]);
    } finally {
      older.close();
    }
  });

  test("creates only the tables it drops, so an adapter owns its own", () => {
    const created = [...RUN_SCHEMA.matchAll(/CREATE TABLE\s+(\w+)/g)].map((m) => m[1]);
    expect([...created].sort()).toEqual([...RUN_TABLES].sort());
  });

  test("rebuilds any layout but this one, since run history is only a cache", async ({ tmp }) => {
    const path = join(tmp, "other.db");
    const other = new DatabaseSync(path);
    other.exec(
      "CREATE TABLE runs (id TEXT PRIMARY KEY);" +
        " CREATE TABLE run_events (event_id INTEGER PRIMARY KEY); PRAGMA user_version=99;",
    );
    other.close();

    const store = await SqliteRunStore.open(path);
    try {
      expect(store.list()).toEqual([]);
    } finally {
      store.close();
    }
    const reopened = new DatabaseSync(path);
    const tables = reopened
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as { name: string }[];
    const version = (reopened.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    reopened.close();
    expect(tables.map((row) => row.name)).toContain("runs");
    expect(tables.map((row) => row.name)).toContain("run_events");
    expect(version).toBe(RUN_SCHEMA_VERSION);
  });
});

describe("the file on disk", () => {
  test("is created to shrink, so pruned history gives its pages back", async ({ tmp }) => {
    const path = join(tmp, "aireg.db");
    const store = await SqliteRunStore.open(path);
    for (let run = 0; run < 4; run += 1) fill(store, `run_${run}`, 1_000 + run, 600, "job_1");
    store.close();
    expect(pragma(path, "auto_vacuum")).toBe(2);
    expect(pragma(path, "freelist_count")).toBe(0);
  });

  test("converts a file made before it could shrink, keeping its history", async ({ tmp }) => {
    const path = join(tmp, "aireg.db");
    const old = new DatabaseSync(path);
    old.exec(`PRAGMA journal_mode=WAL; ${RUN_SCHEMA} PRAGMA user_version=${RUN_SCHEMA_VERSION};`);
    old.close();
    expect(pragma(path, "auto_vacuum")).toBe(0);
    const before = await SqliteRunStore.open(path);
    fill(before, "run_kept", 1_000, 1, "job_1");
    before.close();

    const store = await SqliteRunStore.open(path);
    // Opening leaves it alone, so a daemon with a large history still starts in time.
    expect(pragma(path, "auto_vacuum")).toBe(0);
    expect(store.convertToIncremental()).toBe(true);
    expect(store.get("run_kept")).toBeDefined();
    store.close();
    expect(pragma(path, "auto_vacuum")).toBe(2);
  });

  test("keeps its write-ahead log bounded, and empties it after forgetting a job", async ({
    tmp,
  }) => {
    const path = join(tmp, "aireg.db");
    const store = await SqliteRunStore.open(path);
    try {
      // A prune that drops a large run writes one large transaction, past the log's limit.
      fill(store, "run_large", 1_000, 10_000, "job_1");
      fill(store, "run_next", 1_001, 1, "job_1");
      expect(store.get("run_large")).toBeUndefined();
      expect((await stat(`${path}-wal`)).size).toBeGreaterThan(WAL_SIZE_LIMIT);
      // journal_size_limit trims it back at the next write, with no TRUNCATE checkpoint.
      fill(store, "run_small", 1_002, 1, "job_2");
      expect((await stat(`${path}-wal`)).size).toBeLessThanOrEqual(WAL_SIZE_LIMIT);
      fill(store, "run_gone", 2_000, 50, "job_gone");
      store.forgetJobs(new Set(["job_1", "job_2"]));
      expect((await stat(`${path}-wal`)).size).toBe(0);
    } finally {
      store.close();
    }
  });

  /** A second connection inside a read transaction, as the console holds while it reads. */
  function reading(path: string): DatabaseSync {
    const reader = new DatabaseSync(path);
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM runs").get();
    return reader;
  }

  test("finishes a run without waiting on a reader of the file", async ({ tmp }) => {
    const path = join(tmp, "aireg.db");
    const store = await SqliteRunStore.open(path);
    fill(store, "run_first", 1_000, 50, "job_1");
    const reader = reading(path);
    try {
      const started = performance.now();
      fill(store, "run_next", 2_000, 50, "job_1");
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(store.get("run_next")?.state).toBe("succeeded");
    } finally {
      reader.close();
      store.close();
    }
  });

  test("forgets a job without waiting on a reader, and still waits on locks after", async ({
    tmp,
  }) => {
    const path = join(tmp, "aireg.db");
    const store = await SqliteRunStore.open(path);
    fill(store, "run_gone", 1_000, 50, "job_gone");
    const reader = reading(path);
    try {
      const started = performance.now();
      expect(store.forgetJobs(new Set())).toBe(1);
      expect(performance.now() - started).toBeLessThan(2_000);
    } finally {
      reader.close();
    }
    // The busy timeout is back: a write waits out another process's short lock.
    const locked = join(tmp, "locked");
    const holder = spawn(process.execPath, [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]);
       db.exec("BEGIN IMMEDIATE");
       require("node:fs").writeFileSync(process.argv[2], "");
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
       db.exec("COMMIT");`,
      path,
      locked,
    ]);
    try {
      await vi.waitFor(() => expect(existsSync(locked)).toBe(true), { timeout: 5_000 });
      const started = performance.now();
      expect(() => fill(store, "run_after", 2_000, 1, "job_1")).not.toThrow();
      // It waited the lock out rather than finding it already gone.
      expect(performance.now() - started).toBeGreaterThan(300);
    } finally {
      holder.kill();
      store.close();
    }
  });

  test("converts a file without waiting on another process's write lock", async ({ tmp }) => {
    const path = join(tmp, "aireg.db");
    const old = new DatabaseSync(path);
    old.exec(`PRAGMA journal_mode=WAL; ${RUN_SCHEMA} PRAGMA user_version=${RUN_SCHEMA_VERSION};`);
    old.close();
    const store = await SqliteRunStore.open(path);
    const locked = join(tmp, "locked");
    const holder = spawn(process.execPath, [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]);
       db.exec("BEGIN IMMEDIATE");
       require("node:fs").writeFileSync(process.argv[2], "");
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
       db.exec("COMMIT");`,
      path,
      locked,
    ]);
    try {
      await vi.waitFor(() => expect(existsSync(locked)).toBe(true), { timeout: 5_000 });
      const started = performance.now();
      expect(store.convertToIncremental()).toBe(false);
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      holder.kill();
      store.close();
    }
  });

  test("opens without waiting on another process's write lock", async ({ tmp }) => {
    const path = join(tmp, "aireg.db");
    const seeded = await SqliteRunStore.open(path);
    fill(seeded, "run_1", 1_000, 1, "job_1");
    seeded.close();
    const locked = join(tmp, "locked");
    const holder = spawn(process.execPath, [
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]);
       db.exec("BEGIN IMMEDIATE");
       require("node:fs").writeFileSync(process.argv[2], "");
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
       db.exec("COMMIT");`,
      path,
      locked,
    ]);
    try {
      await vi.waitFor(() => expect(existsSync(locked)).toBe(true), { timeout: 5_000 });
      const started = performance.now();
      const store = await SqliteRunStore.open(path);
      expect(store.get("run_1")?.state).toBe("succeeded");
      store.close();
      expect(performance.now() - started).toBeLessThan(1_500);
    } finally {
      holder.kill();
    }
  });

  test("records a finished run as finished even when its checkpoint fails", async ({ tmp }) => {
    const path = join(tmp, "aireg.db");
    const store = await SqliteRunStore.open(path);
    const prepare = DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql.includes("wal_checkpoint")) throw new Error("disk I/O error");
      return prepare.call(this, sql);
    });
    try {
      expect(() => fill(store, "run_1", 1_000, 5, "job_1")).not.toThrow();
      expect(store.get("run_1")?.state).toBe("succeeded");
    } finally {
      spy.mockRestore();
      store.close();
    }
  });
});

describe("an unreadable history database", () => {
  test("is moved aside whole and replaced, so the daemon still starts", async ({ tmp }) => {
    const path = join(tmp, "aireg.db");
    (await SqliteRunStore.open(path)).close();
    const bytes = await readFile(path);
    bytes.fill(0xab, 100);
    await writeFile(path, bytes);
    const moved: string[] = [];
    const store = await SqliteRunStore.open(path, (to) => moved.push(to));
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatch(/aireg\.db\.corrupt-\d{8}T\d{6}Z$/);
    const aside = basename(moved[0] as string);
    expect((await readdir(tmp)).filter((name) => name.startsWith(aside))).toEqual([aside]);
    store.close();
  });

  test("keeps only the newest copy moved aside, since each is a whole database", async ({
    tmp,
  }) => {
    const path = join(tmp, "aireg.db");
    await writeFile(`${path}.corrupt-20260101T000000Z`, "old");
    await writeFile(`${path}.corrupt-20260101T000000Z-wal`, "old");
    await writeFile(path, Buffer.alloc(4096, 0xab));
    const moved: string[] = [];
    const store = await SqliteRunStore.open(path, (to) => moved.push(to));
    store.close();
    const aside = (await readdir(tmp)).filter((name) => name.includes(".corrupt-"));
    expect(aside).toEqual([basename(moved[0] as string)]);
  });
});
