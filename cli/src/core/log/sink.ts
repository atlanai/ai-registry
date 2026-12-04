import {
  closeSync,
  copyFileSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { PRIVATE_FILE } from "#core/fs/mode.ts";
import { isMissing } from "#core/fs/path.ts";
import { LOG_FILE } from "#core/product.ts";
import type { LogRecord, Sink } from "./model.ts";

interface FileSinkOptions {
  path: string;
  maxBytes?: number;
  keep?: number;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_KEEP = 4;

/** Synchronous: a process that hands its tail to an async transport loses why it exited. */
export function fileSink(options: FileSinkOptions): Sink {
  const { path, maxBytes = DEFAULT_MAX_BYTES, keep = DEFAULT_KEEP } = options;
  mkdirSync(dirname(path), { recursive: true });

  let fd: number | undefined;
  let written = 0;
  let closed = false;

  function open(): void {
    // Logs carry paths, arguments and redaction markers: owner-only, like credentials.json.
    fd = openSync(path, "a", PRIVATE_FILE);
    written = fstatSync(fd).size;
  }

  function release(): void {
    if (fd === undefined) return;
    const held = fd;
    fd = undefined;
    try {
      closeSync(held);
    } catch {
      // Already gone.
    }
  }

  /** False once another writer rotated or removed the file this one holds open. */
  function live(): boolean {
    if (fd === undefined) return false;
    try {
      return fstatSync(fd).ino === statSync(path).ino;
    } catch {
      // Whatever the stat failed on, a reopen settles it, and logging never throws.
      return false;
    }
  }

  /**
   * Before the write, since rolling after leaves the newest line in the rolled file.
   * A rotation another process holds the lock for is left to it.
   */
  function rollIfFull(incoming: number): void {
    if (written === 0 || written + incoming <= maxBytes) return;
    withRotateLock(path, () => {
      release();
      try {
        shift(path, keep);
      } finally {
        open();
      }
    });
  }

  try {
    open();
  } catch {
    // A log that cannot be opened turns logging off; it never fails the command.
    return { write: () => {}, close: () => {} };
  }

  return {
    write(record: LogRecord): void {
      if (closed) return;
      try {
        if (!live()) {
          release();
          open();
        }
        const line = `${JSON.stringify(record)}\n`;
        const size = Buffer.byteLength(line);
        rollIfFull(size);
        if (fd === undefined) return;
        writeSync(fd, line);
        written += size;
      } catch {
        // A full or unwritable disk must not take the run down with it.
      }
    },
    close(): void {
      closed = true;
      release();
    },
  };
}

/** A directory is the portable atomic mutex; two rotations at once lose a rename. */
function withRotateLock(path: string, rotate: () => void): boolean {
  const lock = `${path}.rotating`;
  try {
    mkdirSync(lock);
  } catch {
    // Held by another rotation, or left by a crash: only a stale one is taken over.
    if (!reclaim(lock)) return false;
  }
  try {
    rotate();
    return true;
  } finally {
    try {
      rmdirSync(lock);
    } catch {
      // Losing the lock directory would wedge every later rotation.
    }
  }
}

/** Far longer than a rotation takes, so a lock this old was left by a crash. */
const ROTATE_STALE_MS = 60_000;

/** A lock left by a crash would otherwise stop rotation for good. */
function reclaim(lock: string): boolean {
  try {
    if (Math.abs(Date.now() - statSync(lock).mtimeMs) <= ROTATE_STALE_MS) return false;
    rmdirSync(lock);
    mkdirSync(lock);
    return true;
  } catch {
    // Raced by another process reclaiming it: the rotation is that one's.
    return false;
  }
}

function shift(path: string, keep: number): void {
  rmSync(`${path}.${keep}`, { force: true, recursive: true });
  for (let index = keep - 1; index >= 1; index -= 1) {
    try {
      renameSync(`${path}.${index}`, `${path}.${index + 1}`);
    } catch {
      // Absent, or held open by a reader on Windows: that rung is skipped.
    }
  }
  try {
    renameSync(path, `${path}.1`);
  } catch (error) {
    // Removed under this process: there is nothing to roll, only a file to start.
    if (!isMissing(error)) throw error;
  }
}

/** Diagnostics on stderr, never stdout: stdout carries `--json` output. */
export function stderrSink(): Sink {
  return {
    write(record: LogRecord): void {
      process.stderr.write(`${JSON.stringify(record)}\n`);
    },
  };
}

export function multiSink(...sinks: readonly Sink[]): Sink {
  return {
    write: (record) => {
      for (const sink of sinks) sink.write(record);
    },
    close: () => {
      for (const sink of sinks) sink.close?.();
    },
  };
}

/**
 * Copies a file past `maxBytes` to `.1` and empties it in place, as logrotate's copytruncate
 * does: a service manager holding it open for appending keeps writing to the same file.
 */
export function trimCapture(path: string, maxBytes = DEFAULT_MAX_BYTES): void {
  try {
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) <= maxBytes) return;
    copyFileSync(path, `${path}.1`);
    // What was appended during the copy goes along too, so only a write in the instant before
    // the truncate can be lost, not one landing at any point while a large file copies.
    carryTail(path, `${path}.1`);
    truncateSync(path, 0);
  } catch {
    // A capture that cannot be trimmed must not keep the daemon from starting.
  }
}

function carryTail(from: string, to: string): void {
  // Both sizes and the read come from the open files, so nothing is judged by a stale path check.
  const source = openSync(from, "r");
  try {
    const copy = openSync(to, "a");
    try {
      const copied = fstatSync(copy).size;
      const grown = fstatSync(source).size - copied;
      if (grown <= 0) return;
      const tail = Buffer.alloc(grown);
      const read = readSync(source, tail, 0, grown, copied);
      writeSync(copy, tail, 0, read);
    } finally {
      closeSync(copy);
    }
  } finally {
    closeSync(source);
  }
}

export const DAEMON_LOG_FILE = "daemon.log";
/** What escaped the daemon's logger, such as a crash before it opened its log. */
export const DAEMON_STDERR_FILE = "daemon-stderr.log";

/** Beside the rest of the CLI's state, so `AIREG_HOME` isolates tests too. */
export function logPath(home: string, name = LOG_FILE): string {
  return join(home, "logs", name);
}
