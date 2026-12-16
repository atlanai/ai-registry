import { dirname } from "node:path";
import { DAEMON_START, daemonCheck } from "#cli/commands/doctor/daemon.ts";
import { jobsCheck, readJobHealth } from "#cli/commands/doctor/jobs.ts";
import type { Check, JobHealth } from "#cli/commands/doctor/result.ts";
import { underHome } from "#cli/render/home.ts";
import { readConfig } from "#core/config/repository.ts";
import { logPath } from "#core/log/sink.ts";
import { toolHome } from "#core/store/paths.ts";

interface Found {
  checks: Check[];
  jobs: JobHealth[];
}

/** The daemon, the jobs it runs and where it logs. */
export async function background(): Promise<Found> {
  const config = await readConfig();
  const read = await readJobHealth(config);
  const checks: Check[] = [
    await daemonCheck(config),
    jobsCheck(read, config.paused),
    { name: "logs", ok: true, info: true, detail: underHome(dirname(logPath(toolHome()))) },
  ];
  return { checks, jobs: read.jobs };
}

// Every other aireg command can start the daemon, or replace one on another version.
const LEAVES_DAEMON = ["aireg logs", "aireg doctor", "aireg daemon status", "aireg self update"];

/** Until `aireg daemon start` can settle the daemon, offer only fixes that leave it alone. */
export function heldWhileUnsettled({ checks, jobs }: Found): Found {
  const daemon = checks.find((check) => check.name === "daemon");
  if (daemon === undefined || daemon.ok || daemon.fix === DAEMON_START) return { checks, jobs };
  return {
    checks: checks.map((check) => withFix(check, leavingDaemon(check.fix))),
    jobs: jobs.map((job) => withFix(job, leavingDaemon(job.fix))),
  };
}

function leavingDaemon(fix: string | undefined): string | undefined {
  const kept = fix
    ?.split(" && ")
    .filter(
      (part) =>
        !part.startsWith("aireg ") ||
        LEAVES_DAEMON.some((safe) => part === safe || part.startsWith(`${safe} `)),
    );
  return kept === undefined || kept.length === 0 ? undefined : kept.join(" && ");
}

function withFix<T extends { fix?: string }>(item: T, fix: string | undefined): T {
  const { fix: _dropped, ...rest } = item;
  return (fix === undefined ? rest : { ...rest, fix }) as T;
}
