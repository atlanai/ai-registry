import { resolve } from "node:path";
import { isWithin } from "#adapter/paths.ts";
import { gte, parseVersion } from "#adapter/semver.ts";
import type { OlderCliError } from "#core/engines.ts";
import { envName, isCI, isSet } from "#core/env.ts";
import { AiregError } from "#core/errors.ts";
import { canonical } from "#core/fs/realpath.ts";
import { handOff } from "#core/process.ts";
import { runningEntry } from "#core/release/launch.ts";
import { cliRoot, versionBin } from "#core/release/layout.ts";
import { needsMinimumUpdate } from "#core/release/minimum.ts";
import type { Printer } from "#core/term/printer.ts";
import { isSourceVersion, VERSION } from "#core/version.ts";
import { installBinary, installedAtLeast, pruneOld, switchTo } from "./install.ts";
import {
  describeSize,
  downloadRelease,
  downloadSize,
  type ResolvedRelease,
  resolveRelease,
} from "./release.ts";
import { cacheFrom, readUpdateCache, writeUpdateCache } from "./update-cache.ts";

/** 0.15 MB/s, a slow link that works; a forced update that times out stays below the floor. */
const SLOW_LINK_BYTES_PER_MS = 150;
const MIN_INSTALL_TIMEOUT_MS = 600_000;
/** Above the largest release so far, for a manifest that states no size. */
const ASSUMED_DOWNLOAD_BYTES = 128 * 1024 * 1024;
/** A command below the floor waits on this probe, so it stays short. */
const PROBE_TIMEOUT_MS = 2000;
/** Longer than the floor's probe: the command cannot run at all without this update. */
const REQUIRED_PROBE_TIMEOUT_MS = 15_000;

export function isInstalledCli(
  entry: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (entry === undefined) return false;
  // Both resolved, so a home under a symlinked path still contains its own CLI.
  const root = canonical(resolve(cliRoot(env)));
  const path = canonical(resolve(entry));
  return path !== root && isWithin(root, path);
}

export function skipMinimumUpdate(
  env: NodeJS.ProcessEnv = process.env,
  entry = runningEntry(),
): boolean {
  if (isCI(env) || isSet("DISABLE_UPDATE_CHECK", env) || isSet("SKIP_MIN_UPDATE", env)) return true;
  if (parseVersion(VERSION) === undefined || isSourceVersion(VERSION)) return true;
  return !isInstalledCli(entry, env);
}

/** Passed in, since the daemon layer sits above self. */
export type RecycleDaemon = (entry: string, version: string) => Promise<void>;

/** Every answer is recorded, so the next run's floor check reads it instead of asking. */
export async function probeRelease(
  env: NodeJS.ProcessEnv = process.env,
  $fetch: typeof fetch = fetch,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ResolvedRelease | undefined> {
  try {
    const release = await resolveRelease(env, $fetch, timeoutMs);
    // A cache that will not write only means asking again next run.
    await writeUpdateCache(cacheFrom(release), env).catch(() => undefined);
    return release;
  } catch {
    // An unreachable release server never blocks a command.
    return undefined;
  }
}

export async function installRelease(
  release: ResolvedRelease,
  env: NodeJS.ProcessEnv = process.env,
  $fetch: typeof fetch = fetch,
  failedDownload: (error: unknown) => unknown = (error) => error,
): Promise<void> {
  const timeoutMs = installTimeoutMs(downloadSize(release));
  const bytes = await downloadRelease(release, $fetch, timeoutMs).catch((error: unknown) => {
    throw failedDownload(error);
  });
  await installBinary(release.version, bytes, env);
  await pruneOld(env);
}

export function installTimeoutMs(sizeBytes: number | undefined): number {
  const bytes = sizeBytes ?? ASSUMED_DOWNLOAD_BYTES;
  return Math.max(MIN_INSTALL_TIMEOUT_MS, Math.ceil(bytes / SLOW_LINK_BYTES_PER_MS));
}

export type MinimumUpdate = { kind: "skip" } | { kind: "reexec"; code: number };

export async function applyMinimumUpdate(
  printer: Printer,
  argv: string[],
  recycle: RecycleDaemon,
  env: NodeJS.ProcessEnv = process.env,
): Promise<MinimumUpdate> {
  if (skipMinimumUpdate(env)) return { kind: "skip" };
  // The cache only says to look; what gets installed comes from a freshly verified manifest.
  if (!needsMinimumUpdate(VERSION, (await readUpdateCache(env))?.minimumVersion)) {
    return { kind: "skip" };
  }
  const found = await probeRelease(env);
  const floor = found?.minimumVersion;
  if (found === undefined || floor === undefined || !needsMinimumUpdate(VERSION, floor)) {
    return { kind: "skip" };
  }

  // Said before the download: a silent multi-minute stall reads as a hang.
  printer.hint(
    `aireg ${VERSION} is older than the oldest supported version, ${floor}. Updating to ${found.version}${describeSize(downloadSize(found))}.`,
  );
  await installRelease(found, env);
  await recycle(versionBin(found.version, env), found.version);
  return { kind: "reexec", code: await reexec(found.version, argv, env) };
}

interface RequiredUpdateHooks {
  skip?: (env: NodeJS.ProcessEnv) => boolean;
  fetch?: typeof fetch;
  reexec?: typeof reexec;
}

/**
 * Switches to a version on disk that meets `needed`, else installs the channel's newest release
 * when it does, then reruns the command on it.
 */
export async function updateToRequired(
  printer: Printer,
  argv: string[],
  needed: OlderCliError,
  recycle: RecycleDaemon,
  env: NodeJS.ProcessEnv = process.env,
  hooks: RequiredUpdateHooks = {},
): Promise<number> {
  // The rerun skips, so a release that still falls short cannot loop.
  if ((hooks.skip ?? skipMinimumUpdate)(env)) throw needed;
  const rerun = async (version: string): Promise<number> => {
    await recycle(versionBin(version, env), version);
    return (hooks.reexec ?? reexec)(version, argv, env);
  };
  // Undoes a rollback below what the adapter needs, so it is said rather than done silently.
  const local = await installedAtLeast(needed.needs, env);
  if (local !== undefined) {
    printer.hint(
      `Switching to aireg ${local}, which ${needed.subject.replace(/^The /, "the ")} needs.`,
    );
    await switchTo(local, env);
    return rerun(local);
  }
  const $fetch = hooks.fetch ?? fetch;
  const found = await probeRelease(env, $fetch, REQUIRED_PROBE_TIMEOUT_MS);
  if (found === undefined) {
    throw cannotUpdate(
      needed,
      "the release server could not be reached to update it",
      "Check your connection, then run it again.",
    );
  }
  if (!gte(found.version, needed.needs)) {
    throw cannotUpdate(
      needed,
      `the newest release is ${found.version}`,
      "Run `aireg self update` once a release that meets it is out.",
    );
  }
  printer.hint(
    `${needed.message} Updating to ${found.version}${describeSize(downloadSize(found))}.`,
  );
  await installRelease(found, env, $fetch, (error) =>
    cannotUpdate(
      needed,
      `the download of aireg ${found.version} failed, so nothing was changed`,
      "Check your connection, then run it again to retry the download.",
      error,
    ),
  );
  return rerun(found.version);
}

function cannotUpdate(
  needed: OlderCliError,
  why: string,
  hint: string,
  cause?: unknown,
): AiregError {
  return new AiregError(`${needed.message.replace(/\.$/, "")}, and ${why}.`, {
    code: needed.code,
    hint,
    cause,
  });
}

/** A plain spawn: the new version is another executable, and this process is the old one. */
function reexec(version: string, argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return handOff(versionBin(version, env), argv, { ...env, [envName("SKIP_MIN_UPDATE")]: "1" });
}
