import type { UiPlan } from "../../../src/cli/ui/protocol.ts";

/** Matches `shown` in `src/core/child/commands.ts` so the previewed command is identical. */
const SAFE_WORD = /^[\w@%+=:,./-]+$/;
const YES_MARKER = " --yes -- ";
const UNTRUSTED_WARNING = /^warning: Would not install .+ that run as you\.$/;
const UNTRUSTED_HINT = /^hint: Read what (?:it runs|they run), then run /;

interface DryRunSummary {
  tone: "ok" | "warn" | "neutral";
  badge: string;
  text: string;
}

/** Trusted plugin names in the plan's own order, matching `Operations.apply`. */
export function selectedTrust(plan: UiPlan, trust: ReadonlySet<string>): string[] {
  return plan.trustNeeded.map((need) => need.plugin).filter((plugin) => trust.has(plugin));
}

export function canInstall(plan: UiPlan | undefined, trust: ReadonlySet<string>): boolean {
  return plan !== undefined && (plan.changes.length > 0 || selectedTrust(plan, trust).length > 0);
}

export function installDisabledHint(
  plan: UiPlan | undefined,
  trust: ReadonlySet<string>,
): string | undefined {
  if (plan === undefined) return "Run the dry run first";
  if (canInstall(plan, trust)) return undefined;
  if (plan.trustNeeded.length > 0) return "Trust a plugin to install it";
  return "Nothing to install";
}

/** Inserts `--trust=<plugin>` where `commands.add` places it, right before `--yes --`. */
export function installCommand(baseCommand: string, trusted: readonly string[]): string {
  if (trusted.length === 0) return baseCommand;
  const flags = trusted.map((name) => shellWord(`--trust=${name}`)).join(" ");
  const at = baseCommand.indexOf(YES_MARKER);
  if (at === -1) return `${baseCommand} ${flags}`;
  return `${baseCommand.slice(0, at)} ${flags}${baseCommand.slice(at)}`;
}

export function dryRunPreview(plan: UiPlan, trust: ReadonlySet<string>): DryRunSummary {
  const trusted = plan.trustNeeded.filter((need) => trust.has(need.plugin));
  const untrusted = plan.trustNeeded.filter((need) => !trust.has(need.plugin));
  const lines = [
    ...plan.changes.map(
      (change) =>
        `${change.action.padEnd(8)} ${change.name}${change.version ? `  v${change.version}` : ""}`,
    ),
    ...trusted.map((need) => `${"install".padEnd(8)} ${need.plugin}  (trusted)`),
    ...untrusted.map((need) => `${"skip".padEnd(8)} ${need.plugin}  (needs trust)`),
  ];
  const summary =
    lines.length > 0 ? lines.join("\n") : "Nothing would change; everything is current.";
  const extra = dryRunOutput(plan.output, trusted.length > 0);
  const text = extra === "" ? summary : `${summary}\n\n${extra}`;
  const { tone, badge } = dryRunStatus(plan.changes.length, trusted.length, untrusted.length);
  return { tone, badge, text };
}

export function firstInstalledName(
  plan: UiPlan | undefined,
  trust: ReadonlySet<string>,
): string | undefined {
  if (plan === undefined) return undefined;
  return plan.changes[0]?.name ?? selectedTrust(plan, trust)[0];
}

/** Matches `confirmTrust` in `src/cli/prompt/confirm-plan.ts`. */
export function trustDescription(carries: readonly string[]): string {
  const what =
    carries.length <= 1
      ? (carries[0] ?? "programs")
      : `${carries.slice(0, -1).join(", ")} and ${carries.at(-1)}`;
  return `carries ${what}, which a target that loads it runs as you.`;
}

function shellWord(value: string): string {
  return SAFE_WORD.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function dryRunStatus(
  changes: number,
  trusted: number,
  untrusted: number,
): Pick<DryRunSummary, "tone" | "badge"> {
  if (changes === 0 && trusted === 0) {
    return untrusted > 0
      ? { tone: "warn", badge: "Needs trust" }
      : { tone: "neutral", badge: "Nothing to do" };
  }
  if (untrusted > 0) return { tone: "warn", badge: `${untrusted} untrusted` };
  return { tone: "ok", badge: "Ready" };
}

/** Drops the stale untrusted warning once trust is ticked, keeping any other CLI warnings. */
function dryRunOutput(output: string, anyTrusted: boolean): string {
  if (output === "" || !anyTrusted) return output;
  const raw = output.split("\n");
  const kept: string[] = [];
  for (let at = 0; at < raw.length; at++) {
    const line = raw[at] ?? "";
    if (UNTRUSTED_WARNING.test(line)) {
      if (UNTRUSTED_HINT.test(raw[at + 1] ?? "")) at += 1;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}
