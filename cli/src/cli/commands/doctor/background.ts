import { dirname } from "node:path";
import { DAEMON_START, daemonCheck } from "#cli/commands/doctor/daemon.ts";
import { jobsCheck, readJobHealth } from "#cli/commands/doctor/jobs.ts";
import type { Check, JobHealth } from "#cli/commands/doctor/result.ts";
import { underHome } from "#cli/render/home.ts";
import { readConfig } from "#core/config/repository.ts";
import { logPath } from "#core/log/sink.ts";
import { toolHome } from "#core/store/paths.ts";

/** The daemon, the jobs it runs and where it logs. */
export async function background(): Promise<{ checks: Check[]; jobs: JobHealth[] }> {
  const config = await readConfig();
  const daemon = await daemonCheck(config);
  const read = await readJobHealth(config);
  // Every job command replaces a daemon on another version; until `aireg daemon start` can
  // settle it, offer only what reads the logs.
  const settled = daemon.ok || daemon.fix === DAEMON_START;
  const jobs = settled ? read.jobs : read.jobs.map((job) => withFix(job, logsOnly(job.fix)));
  const status = jobsCheck(read, config.paused);
  const checks: Check[] = [
    daemon,
    settled ? status : withFix(status, logsOnly(status.fix)),
    { name: "logs", ok: true, info: true, detail: underHome(dirname(logPath(toolHome()))) },
  ];
  return { checks, jobs };
}

function logsOnly(fix: string | undefined): string | undefined {
  const kept = fix?.split(" && ").filter((part) => part.startsWith("aireg logs "));
  return kept === undefined || kept.length === 0 ? undefined : kept.join(" && ");
}

function withFix<T extends { fix?: string }>(item: T, fix: string | undefined): T {
  const { fix: _dropped, ...rest } = item;
  return (fix === undefined ? rest : { ...rest, fix }) as T;
}
