import { dirname } from "node:path";
import { daemonCheck } from "#cli/commands/doctor/daemon.ts";
import { jobsCheck, readJobHealth } from "#cli/commands/doctor/jobs.ts";
import type { Check, JobHealth } from "#cli/commands/doctor/result.ts";
import { underHome } from "#cli/render/home.ts";
import { readConfig } from "#core/config/repository.ts";
import { logPath } from "#core/log/sink.ts";
import { toolHome } from "#core/store/paths.ts";

/** The daemon, the jobs it runs and where it logs. */
export async function background(): Promise<{ checks: Check[]; jobs: JobHealth[] }> {
  const config = await readConfig();
  const read = await readJobHealth(config);
  const checks: Check[] = [
    await daemonCheck(config),
    jobsCheck(read, config.paused),
    { name: "logs", ok: true, info: true, detail: underHome(dirname(logPath(toolHome()))) },
  ];
  return { checks, jobs: read.jobs };
}
