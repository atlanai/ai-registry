import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, vi } from "vitest";
import { RunEventType } from "#core/run/model.ts";
import { test } from "#test/kit/fixtures.ts";
import { SqliteRunStore } from "./store.ts";
import { RUN_SCHEMA } from "./store-schema.ts";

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

describe("schema versions", () => {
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
});

describe("the file on disk", () => {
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
});
