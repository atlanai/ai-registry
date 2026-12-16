import { messageOf } from "#adapter/errors.ts";
import { gte } from "#adapter/semver.ts";
import { plural, sanitizeText } from "#adapter/text.ts";
import type { Check } from "#cli/commands/doctor/result.ts";
import type { RegistryConfig } from "#core/config/model.ts";
import { releaseStamp } from "#core/release/stamp.ts";
import { VERSION } from "#core/version.ts";
import { type DaemonProbe, probeDaemon } from "#daemon/process/lifecycle.ts";

export const DAEMON_START = "aireg daemon start";

/** Asks the daemon its version and never starts one, unlike every job command. */
export async function daemonCheck(config: RegistryConfig): Promise<Check> {
  let probe: DaemonProbe;
  try {
    probe = await probeDaemon(VERSION);
  } catch (error) {
    return { name: "daemon", ok: false, detail: sanitizeText(messageOf(error), 500) };
  }
  return daemonState(probe, config);
}

function daemonState(probe: DaemonProbe, config: RegistryConfig): Check {
  const start = DAEMON_START;
  const scheduled = config.paused ? 0 : config.jobs.filter((job) => job.schedule.enabled).length;
  switch (probe.status) {
    case "down":
      return scheduled === 0
        ? { name: "daemon", ok: true, detail: "not running, and no job needs it" }
        : {
            name: "daemon",
            ok: false,
            detail: `not running, so ${plural(scheduled, "scheduled job")} cannot run`,
            fix: start,
          };
    case "stopping":
      return { name: "daemon", ok: true, info: true, detail: `${probe.version}, stopping` };
    case "outdated":
      return {
        name: "daemon",
        ok: false,
        detail: `an older daemon (pid ${probe.pid}) is running`,
        fix: start,
      };
    case "foreign":
      return { name: "daemon", ok: false, detail: "another program answers at its socket" };
    case "ready":
      return ready(probe.version, start);
  }
}

function ready(version: string, start: string): Check {
  if (version === VERSION) return { name: "daemon", ok: true, detail: `${version}, running` };
  // As `aireg daemon start` decides it, so its fix replaces exactly the daemons flagged here.
  if (!gte(version, VERSION)) {
    return {
      name: "daemon",
      ok: false,
      detail: `${version} is running, older than this aireg (${VERSION})`,
      fix: start,
    };
  }
  // A problem too: every job command from this aireg would replace it with an older one.
  const newer = `${version} is running, newer than this aireg (${VERSION})`;
  // A build without a release stamp cannot update itself.
  return releaseStamp() === undefined
    ? { name: "daemon", ok: false, detail: newer }
    : { name: "daemon", ok: false, detail: newer, fix: "aireg self update" };
}
