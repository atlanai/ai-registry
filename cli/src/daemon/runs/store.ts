import { chmod, mkdir, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { isAbsent } from "#adapter/files.ts";
import { quoted } from "#adapter/text.ts";
import { AiregError, ErrorCode } from "#core/errors.ts";
import { PRIVATE_DIR, PRIVATE_FILE } from "#core/fs/mode.ts";
import { isMissing } from "#core/fs/path.ts";
import { DATABASE_FILE } from "#core/product.ts";
import {
  EMPTY_RUN_COUNTS,
  isActive,
  isRunTrigger,
  type RunCounts,
  RunErrorCode,
  type RunEvent,
  RunEventType,
  type RunRecord,
  type RunState,
} from "#core/run/model.ts";
import {
  type AppendRunEvent,
  type CreateRun,
  type FinishRun,
  MAX_PAGE_SIZE,
  type RunQuery,
  type RunStore,
} from "#core/run/store.ts";
import { stateDir } from "#core/store/paths.ts";
import type { RunScheduling } from "./failure.ts";
import { toCounts, toEvent, toRun, toScheduling } from "./store-rows.ts";
import {
  ACTIVE,
  RUN_EVENTS_PER_ACCOUNT,
  RUN_EVENTS_PER_JOB,
  RUN_HISTORY_PER_ACCOUNT,
  RUN_HISTORY_PER_JOB,
  RUN_SCHEMA,
  RUN_SCHEMA_VERSION,
  RUN_TABLES,
  RUNS_INDEXES,
  runsTable,
  WAL_SIZE_LIMIT,
} from "./store-schema.ts";

type Row = Record<string, unknown>;

/** How long a statement waits on another connection's lock before it fails. */
const BUSY_TIMEOUT_MS = 5000;
const SQLITE_BUILTIN = ["node", "sqlite"].join(":");

const RUN_COLUMNS = `
  id, job_id, account_id, config_revision, mode, trigger, state, step,
  requested_at_ms, started_at_ms, deadline_at_ms, finished_at_ms, error_code, retryable`;

const EVENT_COLUMNS = `
  id, run_id, seq, occurred_at_ms, event_type, step, artifact, kind,
  disposition, operation, outcome, error_code, retryable, data_json`;

/** Aggregated from the events, so what a run reports and what it recorded cannot drift. */
const COUNTS_SELECT = `
  SELECT run_id,
    COUNT(*) AS examined,
    SUM(CASE WHEN outcome = 'changed' THEN 1 ELSE 0 END) AS changed,
    SUM(CASE WHEN outcome = 'skipped' THEN 1 ELSE 0 END) AS skipped,
    SUM(CASE WHEN outcome = 'attention' THEN 1 ELSE 0 END) AS attention,
    SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed
  FROM run_events
  WHERE event_type = '${RunEventType.ItemSettled}'`;

function encoded(value: unknown): string {
  return JSON.stringify(value ?? {});
}

function scalar(value: string | undefined): string | null {
  return value ?? null;
}

export function runDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDir(env), DATABASE_FILE);
}

/** SQLITE_CORRUPT and SQLITE_NOTADB, the two ways a database file is past reading. */
function unreadable(error: unknown): boolean {
  const { errcode, message } = (error ?? {}) as { errcode?: unknown; message?: unknown };
  if (typeof errcode === "number" && [11, 26].includes(errcode & 0xff)) return true;
  return typeof message === "string" && /malformed|not a database/i.test(message);
}

export class SqliteRunStore implements RunStore {
  readonly #database: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  readonly #sequences = new Map<string, number>();
  /**
   * A finished run records no more items, so its counts are read once. The scheduler
   * reads the recent runs of every job each second, and counting their items again
   * each time kept the daemon's one thread busy.
   */
  readonly #settledCounts = new Map<string, RunCounts>();

  private constructor(database: DatabaseSync) {
    this.#database = database;
  }

  create(input: CreateRun): RunRecord {
    // The table does not check it, so a typo would otherwise reach history unnoticed.
    if (!isRunTrigger(input.trigger)) {
      throw new AiregError(`Unknown run trigger ${quoted(input.trigger)}.`, {
        code: ErrorCode.Invalid,
      });
    }
    return this.#transaction(() => {
      this.#prepare(
        `INSERT INTO runs (
            id, job_id, account_id, config_revision, mode, trigger,
            state, requested_at_ms, deadline_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      ).run(
        input.id,
        scalar(input.jobId),
        input.accountId,
        input.configRevision,
        input.mode,
        input.trigger,
        input.requestedAtMs,
        input.deadlineAtMs,
      );
      this.#event(input.id, { occurredAtMs: input.requestedAtMs, eventType: RunEventType.Queued });
      return this.get(input.id) as RunRecord;
    });
  }

  start(id: string, step: string, atMs: number): RunRecord {
    return this.#transaction(() => {
      const changed = this.#prepare(
        "UPDATE runs SET state = 'running', step = ?, started_at_ms = ? WHERE id = ? AND state = 'queued'",
      ).run(step, atMs, id).changes;
      if (changed !== 1) {
        throw new AiregError(`Run ${quoted(id)} is not queued.`, { code: ErrorCode.Conflict });
      }
      this.#event(id, { occurredAtMs: atMs, eventType: RunEventType.Started, step });
      return this.get(id) as RunRecord;
    });
  }

  progress(id: string, step: string, event: AppendRunEvent): RunEvent | undefined {
    return this.#transaction(() => {
      const moved = this.#prepare(
        "UPDATE runs SET step = ? WHERE id = ? AND state = 'running'",
      ).run(step, id).changes;
      return moved === 1 ? this.#event(id, event) : undefined;
    });
  }

  /** A deleted job leaves its run history behind, and nothing else reclaims it. */
  forgetJobs(live: ReadonlySet<string>): number {
    const rows = this.#prepare(
      "SELECT DISTINCT job_id FROM runs WHERE job_id IS NOT NULL",
    ).all() as { job_id: string }[];
    const stale = rows.map(({ job_id }) => job_id).filter((id) => !live.has(id));
    for (const id of stale) {
      this.#prepare("DELETE FROM runs WHERE job_id = ?").run(id);
    }
    if (stale.length > 0) {
      this.#settledCounts.clear();
      this.#reclaim();
      this.#checkpoint("TRUNCATE");
    }
    return stale.length;
  }

  finish(id: string, result: FinishRun): RunRecord {
    this.#sequences.delete(id);
    const finished = this.#transaction(() => {
      const changed = this.#prepare(
        `UPDATE runs SET state = ?, step = NULL, finished_at_ms = ?, error_code = ?, retryable = ?
           WHERE id = ? AND ${ACTIVE}`,
      ).run(
        result.state,
        result.finishedAtMs,
        scalar(result.errorCode),
        result.retryable === true ? 1 : 0,
        id,
      ).changes;
      if (changed !== 1) {
        throw new AiregError(`Run ${quoted(id)} has already finished, or does not exist.`, {
          code: ErrorCode.Conflict,
        });
      }
      this.#event(id, {
        occurredAtMs: result.finishedAtMs,
        eventType: RunEventType.Finished,
        ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
        retryable: result.retryable === true,
        // On the event rather than a column, so a daemon of another version reads the same file.
        data: {
          state: result.state,
          ...(result.lockDigest === undefined ? {} : { lockDigest: result.lockDigest }),
          ...(result.notBeforeMs === undefined ? {} : { notBeforeMs: result.notBeforeMs }),
        },
      });
      const record = this.get(id) as RunRecord;
      this.#prune(record);
      return record;
    });
    this.#checkpoint("PASSIVE");
    return finished;
  }

  get(id: string): RunRecord | undefined {
    const row = this.#prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`).get(id);
    return row === undefined ? undefined : this.#hydrate([row as Row])[0];
  }

  activeJob(jobId: string): RunRecord | undefined {
    const row = this.#prepare(
      `SELECT ${RUN_COLUMNS} FROM runs
         WHERE job_id = ? AND ${ACTIVE}
         ORDER BY requested_at_ms DESC, id DESC LIMIT 1`,
    ).get(jobId);
    return row === undefined ? undefined : this.#hydrate([row as Row])[0];
  }

  list(query: RunQuery = {}): RunRecord[] {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), MAX_PAGE_SIZE);
    // Only the filters given: an `? IS NULL OR` filter keeps SQLite from using an index,
    // so every list read the whole table.
    const filters = Object.entries({
      job_id: query.jobId,
      account_id: query.accountId,
      state: query.state,
    }).flatMap(([column, value]) => (value === undefined ? [] : [[column, value] as const]));
    const where =
      filters.length === 0
        ? ""
        : `WHERE ${filters.map(([column]) => `${column} = ?`).join(" AND ")}`;
    const rows = this.#prepare(
      `SELECT ${RUN_COLUMNS} FROM runs ${where}
         ORDER BY requested_at_ms DESC, id DESC LIMIT ?`,
    ).all(...filters.map(([, value]) => value), limit) as Row[];
    return this.#hydrate(rows);
  }

  events(runId: string, afterEventId = 0, limit?: number): RunEvent[] {
    const query = `SELECT ${EVENT_COLUMNS} FROM run_events
      WHERE run_id = ? AND id > ? ORDER BY seq`;
    const rows =
      limit === undefined
        ? this.#prepare(query).all(runId, afterEventId)
        : this.#prepare(`${query} LIMIT ?`).all(runId, afterEventId, limit);
    return rows.map((row) => toEvent(row as Row));
  }

  notableEvents(runId: string): RunEvent[] {
    const rows = this.#prepare(
      `SELECT ${EVENT_COLUMNS} FROM run_events
         WHERE run_id = ? AND (
           error_code IS NOT NULL
           OR (disposition = 'publish' AND operation = 'publish' AND outcome = 'attention')
           OR (event_type = ? AND json_type(data_json, '$.paths') = 'array')
         )
         ORDER BY seq`,
    ).all(runId, RunEventType.ItemSettled);
    return rows.map((row) => toEvent(row as Row));
  }

  lastEvent(runId: string): RunEvent | undefined {
    const row = this.#prepare(
      `SELECT ${EVENT_COLUMNS} FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1`,
    ).get(runId);
    return row === undefined ? undefined : toEvent(row as Row);
  }

  /** By run id; a run that recorded none, or a value this daemon does not read, is left out. */
  scheduling(runIds: readonly string[]): Map<string, RunScheduling> {
    if (runIds.length === 0) return new Map();
    const holes = runIds.map(() => "?").join(", ");
    const rows = this.#prepare(
      `SELECT run_id, json_extract(data_json, '$.lockDigest') AS lock_digest,
           json_extract(data_json, '$.notBeforeMs') AS not_before_ms
         FROM run_events WHERE event_type = ? AND run_id IN (${holes})`,
    ).all(RunEventType.Finished, ...runIds) as Row[];
    return new Map(
      rows.flatMap((row) => {
        const kept = toScheduling(row);
        return Object.keys(kept).length === 0 ? [] : [[String(row.run_id), kept] as const];
      }),
    );
  }

  abandonActive(atMs: number): number {
    return this.#transaction(() => {
      const rows = this.#prepare(`SELECT id FROM runs WHERE ${ACTIVE}`).all() as { id: string }[];
      const changed = Number(
        this.#prepare(
          `UPDATE runs SET state = 'abandoned', step = NULL, finished_at_ms = ?,
              error_code = ?, retryable = 1
             WHERE ${ACTIVE}`,
        ).run(atMs, RunErrorCode.DaemonRestarted).changes,
      );
      for (const { id } of rows) {
        this.#event(id, {
          occurredAtMs: atMs,
          eventType: RunEventType.Finished,
          errorCode: RunErrorCode.DaemonRestarted,
          retryable: true,
          data: { state: "abandoned" },
        });
      }
      return changed;
    });
  }

  /** History is a cache, so an unreadable database is moved aside rather than block startup. */
  static async open(
    path: string,
    movedAside: (to: string) => void = () => {},
  ): Promise<SqliteRunStore> {
    try {
      return await SqliteRunStore.#openAt(path);
    } catch (error) {
      if (path === ":memory:" || !unreadable(error)) throw error;
      const to = `${path}.corrupt-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}`;
      // Sidecars first: one that will not move leaves the database where it was.
      for (const suffix of ["-wal", "-shm", ""]) {
        // A database without a write-ahead log has no -wal or -shm to move.
        await rename(`${path}${suffix}`, `${to}${suffix}`).catch((moving: unknown) => {
          if (!isAbsent(moving)) throw moving;
        });
      }
      movedAside(to);
      await dropOlderAside(path, to);
      return SqliteRunStore.#openAt(path);
    }
  }

  /**
   * For a reader beside the daemon: never rebuilds, moves or writes the history, so another
   * version's is refused rather than dropped. SQLite may still leave its -wal and -shm files.
   */
  static async openReadOnly(path: string): Promise<SqliteRunStore> {
    const { DatabaseSync } = (await import(SQLITE_BUILTIN)) as typeof import("node:sqlite");
    const database = new DatabaseSync(path, {
      readOnly: true,
      allowExtension: false,
      enableDoubleQuotedStringLiterals: false,
      timeout: BUSY_TIMEOUT_MS,
    });
    try {
      const version = (database.prepare("PRAGMA user_version").get() as Row).user_version;
      if (version !== RUN_SCHEMA_VERSION) {
        throw new AiregError("Run history was written by another aireg version.", {
          code: ErrorCode.Unavailable,
        });
      }
    } catch (error) {
      database.close();
      throw error;
    }
    return new SqliteRunStore(database);
  }

  close(): void {
    this.#database.close();
  }

  /**
   * A file made before auto_vacuum took effect never shrinks, however much is pruned; one VACUUM
   * converts it. Not part of open, so a large file never holds back a daemon that is starting.
   */
  convertToIncremental(): boolean {
    try {
      const mode = (this.#database.prepare("PRAGMA auto_vacuum").get() as Row).auto_vacuum;
      if (mode === 2) return true;
      this.#withoutWaiting(() => this.#database.exec("PRAGMA auto_vacuum=INCREMENTAL; VACUUM;"));
      return true;
    } catch {
      // A full disk or a writer elsewhere: pruning still bounds the history; the next start retries.
      return false;
    }
  }

  static async #openAt(path: string): Promise<SqliteRunStore> {
    const onDisk = path !== ":memory:";
    if (onDisk) {
      await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIR });
      // Also tightens a folder left at 0755.
      await ownerOnly(dirname(path), PRIVATE_DIR);
    }
    const { DatabaseSync } = (await import(SQLITE_BUILTIN)) as typeof import("node:sqlite");
    const database = new DatabaseSync(path, {
      allowExtension: false,
      enableDoubleQuotedStringLiterals: false,
      enableForeignKeyConstraints: true,
      timeout: BUSY_TIMEOUT_MS,
    });
    try {
      await prepare(database, path, onDisk);
    } catch (error) {
      // An open handle would keep SQLite writing beside a file that is then moved aside.
      database.close();
      throw error;
    }
    return new SqliteRunStore(database);
  }

  #prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#database.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #transaction<T>(work: () => T): T {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      // SQLite already rolled back after SQLITE_FULL; a second error must not hide the first.
      if (this.#database.isTransaction) {
        try {
          this.#database.exec("ROLLBACK");
        } catch {
          // Keep the original error.
        }
      }
      throw error;
    }
  }

  #counts(runIds: readonly string[]): Map<string, RunCounts> {
    if (runIds.length === 0) return new Map();
    const holes = runIds.map(() => "?").join(", ");
    const rows = this.#prepare(`${COUNTS_SELECT} AND run_id IN (${holes}) GROUP BY run_id`).all(
      ...runIds,
    ) as Row[];
    return new Map(rows.map((row) => [String(row.run_id), toCounts(row)]));
  }

  #hydrate(rows: Row[]): RunRecord[] {
    const settled = (row: Row) => !isActive(row.state as RunState);
    const kept = (row: Row) => (settled(row) ? this.#settledCounts.get(String(row.id)) : undefined);
    const counts = this.#counts(
      rows.filter((row) => kept(row) === undefined).map((row) => String(row.id)),
    );
    // Not from inside a transaction, which can still roll back.
    const keep = !this.#database.isTransaction;
    return rows.map((row) => {
      const id = String(row.id);
      const found = kept(row) ?? counts.get(id) ?? EMPTY_RUN_COUNTS;
      if (keep && settled(row)) this.#settledCounts.set(id, found);
      return toRun(row, found);
    });
  }

  #event(runId: string, event: AppendRunEvent): RunEvent {
    const sequence =
      this.#sequences.get(runId) ??
      Number(
        (
          this.#prepare(
            "SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM run_events WHERE run_id = ?",
          ).get(runId) as Row
        ).seq,
      );
    const inserted = this.#prepare(
      `INSERT INTO run_events
          (run_id, seq, occurred_at_ms, event_type, step, artifact, kind,
           disposition, operation, outcome, error_code, retryable, data_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      runId,
      sequence,
      event.occurredAtMs,
      event.eventType,
      scalar(event.step),
      scalar(event.artifact),
      scalar(event.kind),
      scalar(event.disposition),
      scalar(event.operation),
      scalar(event.outcome),
      scalar(event.errorCode),
      event.retryable === true ? 1 : 0,
      encoded(event.data),
    );
    this.#sequences.set(runId, sequence + 1);
    const row = this.#prepare(`SELECT ${EVENT_COLUMNS} FROM run_events WHERE id = ?`).get(
      inserted.lastInsertRowid,
    ) as Row;
    return toEvent(row);
  }

  /** One-off runs have no job to prune under, so they are capped per account. */
  #prune(run: RunRecord): void {
    // Up to the run cap and the event budget; the newest is always kept.
    const [scope, key, cap, budget] =
      run.jobId === undefined
        ? [
            "job_id IS NULL AND account_id = ?",
            run.accountId,
            RUN_HISTORY_PER_ACCOUNT,
            RUN_EVENTS_PER_ACCOUNT,
          ]
        : ["job_id = ?", run.jobId, RUN_HISTORY_PER_JOB, RUN_EVENTS_PER_JOB];
    // Never a run still going, one-off runs can overlap, nor the one finishing.
    const pruned = this.#prepare(
      `DELETE FROM runs WHERE ${scope} AND NOT (${ACTIVE}) AND id != ? AND id NOT IN (
           SELECT id FROM (
             SELECT id,
               ROW_NUMBER() OVER newest AS place,
               SUM((SELECT COUNT(*) FROM run_events WHERE run_id = runs.id)) OVER newest AS events
             FROM runs WHERE ${scope}
             WINDOW newest AS (ORDER BY requested_at_ms DESC, id DESC)
           ) WHERE place = 1 OR (place <= ? AND events <= ?)
         ) RETURNING id`,
    ).all(key, run.id, key, cap, budget) as { id: string }[];
    for (const { id } of pruned) this.#settledCounts.delete(id);
    this.#reclaim();
  }

  /** Hands the pages a prune freed back to the filesystem, so the file shrinks with the history. */
  #reclaim(): void {
    this.#database.exec("PRAGMA incremental_vacuum;");
  }

  /**
   * Copies the log back into the file after the transaction commits. PASSIVE never waits on a
   * reader, so a finishing run never stalls, and journal_size_limit trims the log at its next
   * reset. TRUNCATE empties it at once, after the rare large delete, but it calls the busy
   * handler, so it runs with no timeout: under a reader it returns busy instead of waiting.
   * Only disk is at stake, so a failure here never fails the run that just finished.
   */
  #checkpoint(mode: "PASSIVE" | "TRUNCATE"): void {
    try {
      const run = () => this.#prepare(`PRAGMA wal_checkpoint(${mode})`).get();
      if (mode === "TRUNCATE") this.#withoutWaiting(run);
      else run();
    } catch {
      // The next run's checkpoint tries again.
    }
  }

  /** On the daemon's one thread, so another connection's lock makes it fail at once, not stall. */
  #withoutWaiting(work: () => unknown): void {
    this.#database.exec("PRAGMA busy_timeout=0;");
    try {
      work();
    } finally {
      try {
        this.#database.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS};`);
      } catch {
        // A connection that cannot take a pragma fails its next statement anyway.
      }
    }
  }
}

async function prepare(database: DatabaseSync, path: string, onDisk: boolean): Promise<void> {
  // A new file only, and before WAL, whose switch writes the header. On an existing file the
  // pragma takes the write lock; convertToIncremental sets it there, with its VACUUM.
  const pages = Number((database.prepare("PRAGMA page_count").get() as Row).page_count);
  if (pages === 0) database.exec("PRAGMA auto_vacuum=INCREMENTAL;");
  // NORMAL under WAL never corrupts; a power cut may lose the newest events, fine for history.
  database.exec(
    `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA trusted_schema=OFF;
     PRAGMA journal_size_limit=${WAL_SIZE_LIMIT};`,
  );
  // SQLite gives a later -wal or -shm the database's own mode.
  if (onDisk) {
    for (const file of [path, `${path}-wal`, `${path}-shm`]) await ownerOnly(file, PRIVATE_FILE);
  }
  const version = (database.prepare("PRAGMA user_version").get() as Row).user_version;
  // History is a cache, so any layout but this one is rebuilt, never migrated.
  if (version !== RUN_SCHEMA_VERSION) {
    const drops = RUN_TABLES.map((table) => `DROP TABLE IF EXISTS ${table};`).join(" ");
    database.exec(
      `BEGIN IMMEDIATE; ${drops} ${RUN_SCHEMA} PRAGMA user_version=${RUN_SCHEMA_VERSION}; COMMIT;`,
    );
    return;
  }
  if (checksTriggers(database)) widenRuns(database);
}

/** Read from the table itself: a new version number would make an older aireg drop the history. */
function checksTriggers(database: DatabaseSync): boolean {
  const row = database
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'")
    .get() as { sql?: string } | undefined;
  return /\btrigger\s+TEXT\s+NOT\s+NULL\s+CHECK\b/i.test(row?.sql ?? "");
}

/** SQLite's documented table rebuild: foreign keys off, so dropping `runs` keeps its events. */
function widenRuns(database: DatabaseSync): void {
  database.exec("PRAGMA foreign_keys=OFF;");
  try {
    database.exec("BEGIN IMMEDIATE;");
    // Another process may have widened it between the first look and this lock.
    if (checksTriggers(database)) {
      database.exec(
        `${runsTable("runs_widened")}
         INSERT INTO runs_widened SELECT * FROM runs; DROP TABLE runs;
         ALTER TABLE runs_widened RENAME TO runs; ${RUNS_INDEXES}`,
      );
      if (database.prepare("PRAGMA foreign_key_check").all().length > 0) {
        throw new AiregError("Run history has events whose run is missing.", {
          code: ErrorCode.Integrity,
        });
      }
    }
    database.exec("COMMIT;");
  } catch (error) {
    if (database.isTransaction) {
      try {
        database.exec("ROLLBACK;");
      } catch {
        // Keep the original error.
      }
    }
    throw error;
  } finally {
    database.exec("PRAGMA foreign_keys=ON;");
  }
}

/** Each copy moved aside is a whole database; the newest is enough to diagnose with. */
async function dropOlderAside(path: string, kept: string): Promise<void> {
  const prefix = `${basename(path)}.corrupt-`;
  const names = await readdir(dirname(path)).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(prefix) || name.startsWith(basename(kept))) continue;
    await rm(join(dirname(path), name), { force: true }).catch(() => {});
  }
}

/** The history holds paths, session ids and skill names: owner-only, like the logs. */
async function ownerOnly(path: string, mode: number): Promise<void> {
  try {
    await chmod(path, mode);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}
