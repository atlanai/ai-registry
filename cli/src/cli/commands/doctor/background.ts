import { dirname } from "node:path";
import { DAEMON_START, daemonCheck } from "#cli/commands/doctor/daemon.ts";
import { jobsCheck, readJobHealth } from "#cli/commands/doctor/jobs.ts";
import type { Check, JobHealth } from "#cli/commands/doctor/result.ts";
import { underHome } from "#cli/render/home.ts";
import { readConfig } from "#core/config/repository.ts";
import { logPath } from "#core/log/sink.ts";
import { toolHome } from "#core/store/paths.ts";

export interface Background {
  checks: Check[];
  jobs: JobHealth[];
  /** False while the daemon is one `aireg daemon start` cannot settle. */
  settleable: boolean;
}

/** The daemon, the jobs it runs and where it logs. */
export async function background(): Promise<Background> {
  const config = await readConfig();
  const read = await readJobHealth(config);
  const daemon = await daemonCheck(config);
  const checks: Check[] = [
    daemon,
    jobsCheck(read, config.paused),
    { name: "logs", ok: true, info: true, detail: underHome(dirname(logPath(toolHome()))) },
  ];
  return { checks, jobs: read.jobs, settleable: settleable(daemon) };
}

/** Clear, or cleared by `aireg daemon start`: it leaves a newer daemon alone and would kill a busy one. */
export function settleable(daemon: Check): boolean {
  return daemon.ok || daemon.fix === DAEMON_START;
}

// Every other aireg command can start the daemon or replace it; `self update` only with the
// latest release, which is what a newer daemon needs.
const SELF_UPDATE = "aireg self update";
// Quoted or bare, with an extension or `@version`, but not a folder such as `~/.aireg`.
const NAMES_AIREG = /(?<![\w.-])aireg(\.(exe|cmd))?(@\S*)?(?![\w.-])/;

/**
 * Until `aireg daemon start` can settle the daemon, offer no fix that would replace it. Doctor's
 * own fixes keep their safe parts; any other fix is kept whole or dropped.
 */
export function heldWhileUnsettled(
  { checks, jobs, settleable }: Background,
  others: readonly Check[],
): { checks: Check[]; jobs: JobHealth[] } {
  if (settleable) return { checks: [...others, ...checks], jobs };
  return {
    checks: [
      ...others.map((check) => withFix(check, wholeIfSafe(check.fix))),
      ...checks.map((check) => withFix(check, safeParts(check.fix))),
    ],
    jobs: jobs.map((job) => withFix(job, safeParts(job.fix))),
  };
}

const safe = (part: string) =>
  part === SELF_UPDATE || part.startsWith("aireg logs ") || !NAMES_AIREG.test(part);

function safeParts(fix: string | undefined): string | undefined {
  const kept = fix?.split(" && ").filter(safe);
  return kept === undefined || kept.length === 0 ? undefined : kept.join(" && ");
}

// Another's fix may hold an aireg command inside quotes, so it is kept only if it names none else.
function wholeIfSafe(fix: string | undefined): string | undefined {
  if (fix === undefined) return undefined;
  if (fix === SELF_UPDATE) return fix;
  return NAMES_AIREG.test(fix.replace(/^aireg logs\b/, "")) ? undefined : fix;
}

function withFix<T extends { fix?: string }>(item: T, fix: string | undefined): T {
  const { fix: _dropped, ...rest } = item;
  return (fix === undefined ? rest : { ...rest, fix }) as T;
}
