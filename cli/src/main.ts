import { homedir } from "node:os";
import { messageOf } from "#adapter/errors.ts";
import { list, quoted, sanitizeBlock } from "#adapter/text.ts";
import { stopGit } from "#adapters/git/api.ts";
import { registerBuiltinAdapters } from "#adapters/index.ts";
import type { Command, CommandContext } from "#cli/commands/command.ts";
import { lookup, warnHidden } from "#cli/commands/index.ts";
import { findMapFormat, runMap } from "#cli/help/map.ts";
import { printHelp, printShortHelp, unknownCommand } from "#cli/help/print.ts";
import {
  colorWhen,
  findCommand,
  GLOBALS_HINT,
  type GlobalValues,
  misplacedOption,
  misusedGlobal,
  readGlobals,
} from "#cli/options/globals.ts";
import { closest, didYouMean } from "#cli/options/suggest.ts";
import { reportError } from "#cli/render/error.ts";
import { flushTelemetry, noticeFirst } from "#cli/telemetry/queue.ts";
import { sendQueued } from "#cli/telemetry/send.ts";
import { loadAdapters } from "#core/adapter/load.ts";
import { OlderCliError } from "#core/engines.ts";
import { AiregError, ErrorCode, ExitCode } from "#core/errors.ts";
import { releaseLeasesOnInterrupt } from "#core/lease/lease.ts";
import { LogLevelError } from "#core/log/level.ts";
import { type LogBootstrap, openCliLog } from "#core/log/open.ts";
import { readStdin } from "#core/process.ts";
import {
  DAEMON_FLAG,
  REMOVE_AFTER_FLAG,
  TELEMETRY_FLAG,
  UPDATE_CHECK_FLAG,
} from "#core/product.ts";
import { Printer } from "#core/term/printer.ts";
import { NODE_REQUIREMENT, nodeTooOld, VERSION, versionInfo } from "#core/version.ts";
import { extensionHost } from "#daemon/extension-host.ts";
import { recycleDaemon } from "#daemon/process/lifecycle.ts";
import { applyMinimumUpdate, updateToRequired } from "#self/minimum-update.ts";
import { removeAfterExit } from "#self/remove-after-exit.ts";
import { hintUpdate, refreshUpdates, scheduleUpdateCheck } from "#self/update-check.ts";

registerBuiltinAdapters();

// Drops `node:sqlite`'s experimental warning, which a user cannot act on, and a color warning
// that is untrue of aireg. Every other warning stays.
function ignoreNodeWarnings(): void {
  // Node prints warnings from its own listener, so ours has to replace it
  // rather than sit beside it.
  process.removeAllListeners("warning");
  process.on("warning", (warning) => {
    if (warning.name === "ExperimentalWarning" && /SQLite/i.test(warning.message)) return;
    if (/'NO_COLOR' env is ignored/.test(warning.message)) return;
    process.stderr.write(sanitizeBlock(`${warning.name}: ${warning.message}\n`));
  });
}

// `aireg list | head` closes stdout early; without this, node prints an EPIPE stack trace.
function ignoreClosedPipe(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") throw error;
      process.exit(ExitCode.Ok);
    });
  }
}

// Read from the raw argv, since `findCommand` may have picked a different word.
async function mapIfRequested(printer: Printer, argv: string[]): Promise<ExitCode | undefined> {
  const format = findMapFormat(argv);
  if (format === undefined) return undefined;
  return await runMap(printer, format);
}

async function unknownKind(name: string, action: string): Promise<AiregError> {
  const { findRegistry } = await import("#core/filespec/init.ts");
  const { kindsOf, leftOutKind } = await import("#core/filespec/kind-manifests.ts");
  const root = findRegistry(process.cwd());
  const left = root === undefined ? undefined : await leftOutKind(root, name);
  if (left !== undefined) {
    return new AiregError(`The kind ${quoted(name)} is left out: ${left.path} ${left.problem}.`, {
      code: ErrorCode.Invalid,
      hint: `Fix ${left.path}, then run \`aireg registry validate\`.`,
    });
  }
  const { kindCommand } = await import("#core/kinds.ts");
  const kinds = Object.keys(await kindsOf(root));
  const commands = kinds.map(kindCommand);
  const near = kinds.includes(name) ? kindCommand(name) : closest(name, commands);
  return new AiregError(
    `No kind named ${quoted(name)}${root === undefined ? "" : " in this registry"}.`,
    {
      code: ErrorCode.Usage,
      hint: didYouMean(
        near === undefined ? undefined : `aireg ${near} ${action}`,
        `Use ${list(commands, "or")}.`,
      ),
    },
  );
}

/** A stray throw skips main's catch, and handling it suppresses Node's exit, so this exits. */
function reportStrayErrors(printer: Printer): void {
  const report = (error: unknown) => process.exit(reportError(printer, error));
  process.once("uncaughtException", report);
  process.once("unhandledRejection", report);
}

/** The installer's last step on the binary it downloaded; a flag, not a command. */
async function setup(printer: Printer, rest: string[]): Promise<ExitCode> {
  const yes = rest.length === 1 && (rest[0] === "--yes" || rest[0] === "-y");
  if (rest.length > 0 && !yes) {
    const extra = rest.find((arg) => arg !== "--yes" && arg !== "-y") ?? (rest[1] as string);
    throw new AiregError(`\`aireg --setup\` takes only --yes, not ${quoted(extra)}.`, {
      code: ErrorCode.Usage,
      hint: "Run `aireg --setup`, or `aireg --setup --yes` to accept every default.",
    });
  }
  const { install } = await import("#cli/onboarding/setup.ts");
  const context = { argv: [], cwd: homedir(), printer, host: extensionHost(VERSION) };
  const code = (await install(context, yes)) as ExitCode;
  await noticeFirst(printer);
  await flushTelemetry();
  return code;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<ExitCode> {
  ignoreClosedPipe();
  ignoreNodeWarnings();

  const commandIndex = findCommand(argv);
  const name = commandIndex === -1 ? undefined : (argv[commandIndex] as string);
  // A command that fails to load is reported by dispatch, once the printer exists.
  const spec =
    name === undefined || name === "help" ? undefined : await lookup(name).catch(() => undefined);
  const { values, rest } = readGlobals(argv, commandIndex, spec);

  const printer = new Printer({
    format: values.json === true ? "json" : "text",
    verbose: values.verbose === true,
    quiet: values.quiet === true,
    color: colorWhen(values),
  });
  try {
    return await dispatch(argv, commandIndex, rest, printer, values);
  } catch (error) {
    return reportError(printer, error);
  }
}

async function dispatch(
  argv: string[],
  commandIndex: number,
  rest: string[],
  printer: Printer,
  values: GlobalValues,
): Promise<ExitCode> {
  const tooOld = nodeTooOld();
  if (tooOld !== undefined)
    return reportError(
      printer,
      new AiregError(tooOld, {
        hint: `Install a supported Node.js version (${NODE_REQUIREMENT}).`,
      }),
    );

  const misused = misusedGlobal(values);
  if (misused !== undefined) return reportError(printer, misused);

  if (argv.length === 1 && argv[0] === DAEMON_FLAG) {
    // A daemon outlives whatever started it, so it must not keep that
    // process's directory: one it cannot read fails every `process.cwd()`.
    process.chdir(homedir());
    const { runDaemon } = await import("#daemon/runtime.ts");
    return (await runDaemon(VERSION)) as ExitCode;
  }
  if (argv.length === 3 && argv[0] === REMOVE_AFTER_FLAG) {
    // This helper's only job; once it fails there is nobody left to tell.
    await removeAfterExit(Number(argv[1]), argv[2] as string).catch(() => undefined);
    return ExitCode.Ok;
  }
  if (argv.length === 1 && argv[0] === UPDATE_CHECK_FLAG) {
    // A background check: a failure only means asking again next time.
    await refreshUpdates(recycleDaemon).catch(() => undefined);
    return ExitCode.Ok;
  }
  if (argv.length === 1 && argv[0] === TELEMETRY_FLAG) {
    await sendQueued(await readStdin()).catch(() => undefined);
    return ExitCode.Ok;
  }
  // After the daemon branch: the daemon installs its own, which log instead.
  reportStrayErrors(printer);
  // git runs in its own process group, out of reach of the terminal's Ctrl-C.
  releaseLeasesOnInterrupt(stopGit);

  if (argv[0] === "--setup") return await setup(printer, argv.slice(1));

  const name = commandIndex === -1 ? undefined : argv[commandIndex];

  const answered = await answerWithoutCommand(printer, argv, commandIndex, rest, values);
  if (answered !== undefined) return answered;
  if (name === undefined) return ExitCode.Usage;

  const spec: Command | undefined = await lookup(name);
  const action = rest[0];
  const kindAction = action === "new" || action === "bump";
  if (spec === undefined && kindAction) {
    return reportError(printer, await unknownKind(name, action));
  }
  if (spec === undefined) {
    const needed = await olderAdapter();
    if (needed !== undefined) return await updateAndRerun(printer, argv, needed);
    return reportError(printer, await unknownCommand(name, "Run `aireg --help` for the list."));
  }
  if (kindAction) await warnHidden(printer, name);
  return runCommand(printer, argv, name, spec, rest, values);
}

/** `--version`, `--map`, help, and no command at all: answered before any command loads. */
async function answerWithoutCommand(
  printer: Printer,
  argv: string[],
  commandIndex: number,
  rest: string[],
  values: GlobalValues,
): Promise<ExitCode | undefined> {
  const name = commandIndex === -1 ? undefined : argv[commandIndex];
  if (values.version === true && values.help !== true) {
    if (printer.format === "json") {
      printer.json({ ok: true, data: versionInfo() });
    } else {
      printer.info(VERSION);
    }
    return ExitCode.Ok;
  }

  const mapped = await mapIfRequested(printer, argv);
  if (mapped !== undefined) return mapped;

  if (values.help !== true) {
    const misplaced = await misplacedOption(argv, commandIndex);
    if (misplaced !== undefined) return reportError(printer, misplaced);
  }

  if (name === "help" || values.help === true) {
    const strict = name === "help";
    const words = rest.filter((arg) => !arg.startsWith("-"));
    let asked = words;
    if (!strict) asked = name === undefined ? [] : [name, ...words.slice(0, 1)];
    return await printHelp(printer, asked, strict);
  }

  if (name !== undefined) return undefined;
  // No command ran, so --json reports that as the failure the exit status says.
  if (printer.format === "json") {
    return reportError(
      printer,
      new AiregError("No command given.", {
        code: ErrorCode.Usage,
        hint: "Run `aireg --help --json` for the commands, or `aireg --map json` for each one's options.",
      }),
    );
  }
  await printShortHelp(printer);
  return ExitCode.Usage;
}

async function runCommand(
  printer: Printer,
  argv: string[],
  name: string,
  spec: Command,
  rest: string[],
  values: GlobalValues,
): Promise<ExitCode> {
  let log: LogBootstrap;
  try {
    log = openCliLog(VERSION, values["log-level"] as string | undefined);
  } catch (error) {
    // Reached before the logger exists, so this one is only ever printed.
    const message = messageOf(error);
    const code = error instanceof LogLevelError ? ErrorCode.Usage : ErrorCode.Error;
    return reportError(printer, new AiregError(message, { code, hint: GLOBALS_HINT }));
  }
  const command = log.logger.child({ command: name });
  const startedAtMs = Date.now();
  command.info("command starting");
  // Updating aireg from inside its own update or adapter commands would race them.
  const checksUpdates = name !== "self" && name !== "adapter";

  try {
    if (name !== "self") {
      const outcome = await applyMinimumUpdate(printer, argv, recycleDaemon);
      if (outcome.kind === "reexec") return outcome.code as ExitCode;
    }
    const { run } = await spec.load();
    const context: CommandContext = {
      argv: rest,
      cwd: process.cwd(),
      printer,
      host: extensionHost(VERSION),
    };
    await run(context);
    const code = context.exit ?? ExitCode.Ok;
    if (code === ExitCode.Ok && checksUpdates) {
      // An optional hint never changes how the command ended.
      await hintUpdate(printer).catch(() => undefined);
    }
    command.info("command finished", { code, durationMs: Date.now() - startedAtMs });
    return code;
  } catch (error) {
    // The printer says one line to the human; this keeps the cause.
    command.error("command failed", { error, durationMs: Date.now() - startedAtMs });
    if (error instanceof OlderCliError && name !== "self") {
      return await updateAndRerun(printer, argv, error);
    }
    return reportError(printer, error);
  } finally {
    // As above: scheduling the check never changes how the command ended.
    if (checksUpdates) await scheduleUpdateCheck().catch(() => undefined);
    // `self uninstall` deletes the home; writing the notice's marker would make it again.
    if (name !== "self") {
      await noticeFirst(printer);
      await flushTelemetry();
    }
    log.close();
  }
}

/** An adapter's command is missing while the adapter needs a newer aireg; that is the cause. */
async function olderAdapter(): Promise<OlderCliError | undefined> {
  const { broken } = await loadAdapters().catch(() => ({ broken: [] }));
  return broken.map(({ error }) => error).find((error) => error instanceof OlderCliError);
}

async function updateAndRerun(
  printer: Printer,
  argv: string[],
  needed: OlderCliError,
): Promise<ExitCode> {
  try {
    return (await updateToRequired(printer, argv, needed, recycleDaemon)) as ExitCode;
  } catch (error) {
    return reportError(printer, error);
  }
}

const LINGER_MS = 2_000;

/** The dispatcher behind Node's `fetch`, once something has fetched. */
interface FetchDispatcher {
  destroy(): Promise<void>;
}

/**
 * Ends with the event loop rather than `process.exit()`, which can hang for good on Node 24 and
 * 26 while V8 compiles in the background: https://github.com/nodejs/node/issues/64274.
 */
async function finish(code: number): Promise<void> {
  process.exitCode = code;
  // `end`, not an empty write: Bun calls that back before queued output reaches a pipe.
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) => new Promise<void>((resolve) => stream.end(resolve)),
    ),
  );
  // Node's fetch keeps an aborted connection open until its 10 s connect timeout.
  const dispatcher = (globalThis as Record<symbol, FetchDispatcher | undefined>)[
    Symbol.for("undici.globalDispatcher.1")
  ];
  await dispatcher?.destroy().catch(() => undefined);
  // Anything else still open, such as an adapter's socket, must not keep the shell waiting.
  setTimeout(() => process.exit(code), LINGER_MS).unref();
}

await finish(await main());
