import { messageOf } from "#adapter/errors.ts";
import { list, plural } from "#adapter/text.ts";
import type { CommandContext } from "#cli/commands/command.ts";
import { STREAMED } from "#cli/commands/define.ts";
import type { SelfUninstall } from "#cli/commands/self/result.ts";
import { defaultIo } from "#cli/prompt/ask.ts";
import { cancel, interaction, interactive, silence } from "#cli/prompt/interaction.ts";
import { canceled } from "#cli/prompt/model.ts";
import { confirm } from "#cli/prompt/select.ts";
import { note } from "#cli/prompt/spinner.ts";
import { underHome } from "#cli/render/home.ts";
import { AiregError, ErrorCode } from "#core/errors.ts";
import { pad } from "#core/term/format.ts";
import type { Printer, Styler } from "#core/term/printer.ts";
import { VERSION } from "#core/version.ts";
import { autostartState, disableAutostart } from "#daemon/autostart/index.ts";
import { probeDaemon, stopDaemon } from "#daemon/process/lifecycle.ts";
import { type AdapterRemoval, uninstallAdapters } from "#self/adapters.ts";
import { removeFromPath } from "#self/shell-path.ts";
import {
  deleteFolders,
  type Footprint,
  footprint,
  unlinkUserScope,
  untouched,
} from "#self/uninstall.ts";

interface Found extends Footprint {
  daemon: boolean;
  autostart: boolean;
}

interface Planned extends Found {
  adapters: AdapterRemoval[];
}

async function survey(env: NodeJS.ProcessEnv = process.env): Promise<Found> {
  return {
    daemon: (await probeDaemon(VERSION)).status !== "down",
    autostart: (await autostartState())?.registered === true,
    ...(await footprint(env)),
  };
}

/** Turning autostart off stops a managed daemon; one started by hand is stopped after. */
export async function stopEverything(): Promise<{ autostart: boolean }> {
  const change = await disableAutostart();
  await stopDaemon();
  return { autostart: change?.changed === true };
}

export async function uninstall(
  { dryRun, yes }: { dryRun: boolean; yes: boolean },
  context: CommandContext,
): Promise<SelfUninstall | typeof STREAMED> {
  const { printer } = context;
  const found = await survey();

  if (dryRun) {
    return {
      action: "would-uninstall",
      dryRun: true,
      ...found,
      adapters: await uninstallAdapters(true),
    };
  }

  if (!yes) {
    const step = interaction(printer, defaultIo(), false);
    if (!interactive(step)) {
      throw new AiregError("Uninstalling aireg needs confirmation.", {
        code: ErrorCode.Usage,
        hint: `Pass -y, or --dry-run to see what it removes (${silence(step)}).`,
      });
    }
    const planned = { ...found, adapters: await uninstallAdapters(true) };
    note(step.io, printer.errStyle, "Uninstall aireg", planLines(planned, printer.errStyle));
    const agreed = await confirm(
      { message: "Uninstall aireg?", style: printer.errStyle, initial: false },
      step.io,
    );
    if (canceled(agreed) || !agreed) {
      cancel(step);
      return STREAMED;
    }
  }

  let stopped: { autostart: boolean };
  try {
    stopped = await stopEverything();
  } catch (error) {
    throw new AiregError(`Could not stop the daemon: ${messageOf(error)}`, {
      cause: error,
      hint: "Nothing was removed. Run `aireg daemon stop`, then `aireg self uninstall` again.",
    });
  }
  let teardown: { links: string[]; kept: string[] };
  try {
    teardown = await unlinkUserScope(process.env);
  } catch (error) {
    throw new AiregError(`Could not remove your user scope's links: ${messageOf(error)}`, {
      cause: error,
      hint: "Only the daemon was stopped. Fix the cause, then run `aireg self uninstall` again.",
    });
  }
  const kept = [...untouched(), ...teardown.kept];
  // Before the folders go, so an adapter can still read its own state there.
  const adapters = await uninstallAdapters(false);
  const path = await removeFromPath();
  const folders = await deleteFolders();
  const failed = [...path.failed, ...folders.failed];
  if (failed.length > 0) {
    throw new AiregError(`Could not remove ${list(failed.map(underHome))}.`, {
      hint: "Everything else was removed. Delete these by hand.",
    });
  }
  // Only what was on is reported as turned off.
  return {
    action: "uninstalled",
    dryRun: false,
    daemon: found.daemon,
    autostart: found.autostart && stopped.autostart,
    links: teardown.links,
    startupFiles: path.removed,
    folders: folders.deleted,
    kept,
    adapters,
  };
}

export function printUninstall(result: SelfUninstall, printer: Printer): void {
  if (result.action === "would-uninstall") {
    printer.info("Would uninstall aireg:");
    for (const line of planLines(result, printer.style)) printer.info(`  ${line}`);
    return;
  }
  report(printer, result);
}

function planLines(found: Planned, style: Styler): string[] {
  const rows: [string, string[]][] = [];
  const daemon = [found.daemon ? "stop it" : "", found.autostart ? "turn autostart off" : ""];
  if (found.daemon || found.autostart) rows.push(["daemon", [daemon.filter(Boolean).join(", ")]]);
  rows.push(["unlink", found.links.map(underHome)]);
  rows.push(["PATH", found.startupFiles.map(underHome)]);
  rows.push(["delete", found.folders.map(underHome)]);
  rows.push(["adapter", found.adapters.flatMap(adapterLines)]);
  rows.push(["keep", [...found.kept.map(underHome), "each project's .registry/ folder"]]);
  return rows.flatMap(([label, values]) =>
    values.map((value, index) => `${style.dim(pad(index === 0 ? label : "", 8))}${value}`),
  );
}

function adapterLines({ id, removed, error }: AdapterRemoval): string[] {
  if (error !== undefined) return [`${id}: could not say what it removes. ${error}`];
  return removed.map((path) => `${id}: ${underHome(path)}`);
}

function report(printer: Printer, done: Planned): void {
  if (done.daemon && done.autostart)
    printer.success("Stopped the daemon and turned off autostart.");
  else if (done.daemon) printer.success("Stopped the daemon.");
  else if (done.autostart) printer.success("Turned off autostart.");
  if (done.links.length > 0) {
    printer.success(`Removed ${plural(done.links.length, "link")} from target folders.`);
    for (const link of done.links) printer.info(`  ${underHome(link)}`);
  }
  if (done.startupFiles.length > 0) {
    printer.success(`Removed aireg from PATH in ${list(done.startupFiles.map(underHome))}.`);
  }
  for (const { id, removed, error } of done.adapters) {
    if (error !== undefined) {
      printer.warning(`The ${id} adapter could not remove what it placed. ${error}`);
    } else if (removed.length > 0) {
      printer.success(`Removed ${plural(removed.length, "path")} the ${id} adapter placed.`);
      for (const path of removed) printer.info(`  ${underHome(path)}`);
    }
  }
  if (done.folders.length > 0) printer.success(`Deleted ${list(done.folders.map(underHome))}.`);
  for (const path of done.kept) {
    printer.info(`Kept ${underHome(path)}, since aireg did not put it there.`);
  }
  printer.success("Uninstalled aireg.");
  printer.info(
    done.startupFiles.length > 0
      ? "Projects keep their .registry/ folders. Open a new terminal to update PATH."
      : "Projects keep their .registry/ folders.",
  );
}
