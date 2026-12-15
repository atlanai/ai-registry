import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { constants } from "node:os";
import { basename, dirname } from "node:path";
import { canonical } from "#core/fs/realpath.ts";
import { DAEMON_FLAG } from "#core/product.ts";
import { runningEntry } from "#core/release/launch.ts";
import { currentBin, stableBin } from "#core/release/layout.ts";
import { VERSION } from "#core/version.ts";

const FORWARDED = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

/**
 * The binary to hand the daemon to when launchd started the fixed macOS copy and `current` is
 * another version. macOS charges a child's file access to that copy, so its grants still apply.
 */
export function stableHandoff(
  env: NodeJS.ProcessEnv = process.env,
  entry: string | undefined = runningEntry(),
  version: string = VERSION,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "darwin" || entry === undefined) return undefined;
  if (canonical(entry) !== canonical(stableBin(env))) return undefined;
  let target: string;
  try {
    target = realpathSync.native(currentBin(env));
  } catch {
    // No `current` to follow: this copy runs the daemon itself.
    return undefined;
  }
  return basename(dirname(target)) === version ? undefined : target;
}

/** Runs the daemon as a child, so launchd's restart and stop semantics see its exit. */
export function runHandoff(target: string, $spawn: typeof spawn = spawn): Promise<number> {
  return new Promise((resolve) => {
    const child = $spawn(target, [DAEMON_FLAG], { stdio: "inherit" });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    for (const signal of FORWARDED) process.on(signal, forward);
    const done = (code: number) => {
      for (const signal of FORWARDED) process.off(signal, forward);
      resolve(code);
    };
    child.once("error", () => done(1));
    child.once("exit", (code, signal) =>
      done(code ?? (signal === null ? 1 : 128 + constants.signals[signal])),
    );
  });
}
