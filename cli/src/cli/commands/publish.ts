import type { PublishResult } from "#adapter/index.ts";
import { isLocalPath } from "#adapter/paths.ts";
import { gather, reachExports } from "#cli/commands/publish/choose.ts";
import {
  boundFor,
  destinationFrom,
  destinationOf,
  intoClone,
  nameOne,
  refuseUndeclared,
  savedDefault,
  writableFirst,
} from "#cli/commands/publish/destination.ts";
import { follow } from "#cli/commands/publish/follow.ts";
import type { Own } from "#cli/commands/publish/options.ts";
import { edgesOf, opener, planAll } from "#cli/commands/publish/plan.ts";
import { renderPublish, report } from "#cli/commands/publish/render.ts";
import type { PublishOutcome, PublishProblem } from "#cli/commands/publish/result.ts";
import { review, type Sending } from "#cli/commands/publish/review.ts";
import { sendTo } from "#cli/commands/publish/send.ts";
import { PUBLISH_COMMAND } from "#cli/commands/publish/spec.ts";
import { type Parsed, parse } from "#cli/options/parse.ts";
import { defaultIo } from "#cli/prompt/ask.ts";
import { type Interaction, interaction, interactive } from "#cli/prompt/interaction.ts";
import { noteUserScope } from "#cli/render/where.ts";
import { AiregError, ErrorCode, ExitCode } from "#core/errors.ts";
import type { Export, RegistrySource } from "#core/manifest/model.ts";
import type { Printer } from "#core/term/printer.ts";
import { knownRegistries } from "#engine/address/registries.ts";
import { inDependencyOrder, publishWants, type Skipped, takenBy } from "#engine/publish/exports.ts";
import {
  type Destination,
  namespacesIn,
  type Published,
  writableRegistries,
} from "#engine/publish/target.ts";
import type { Work } from "#engine/publish/work.ts";
import { type Loaded, load } from "#engine/scope/load.ts";
import type { CommandContext } from "./command.ts";
import { defineCommand, STREAMED } from "./define.ts";

export const { run } = defineCommand({
  spec: PUBLISH_COMMAND,
  parse: (argv): Parsed<Own> => parse<Own>(argv, PUBLISH_COMMAND),
  run: publish,
  data: (outcome) => outcome.data,
  text: renderPublish,
});

async function publish(
  parsed: Parsed<Own>,
  context: CommandContext,
): Promise<PublishOutcome | typeof STREAMED> {
  const { positionals, common, own } = parsed;
  const printer = context.printer;
  if (own.format !== undefined && printer.format === "json") {
    throw new AiregError("--format and --json cannot be used together.", {
      code: ErrorCode.Usage,
      hint: "Pass `--format markdown` for Markdown, or `--json` for JSON.",
    });
  }
  const markdown = own.format === "markdown";
  const since = own["changed-since"];
  const warnings: string[] = [];
  const step = interaction(printer, defaultIo(), common.yes || (markdown && common.dryRun));
  const loaded = await load(common, context.cwd, "user");
  const known = { ...(await knownRegistries(common, context.cwd)) };
  const declaredOnly = (destination: Destination | undefined) =>
    refuseUndeclared(destination, known, loaded);
  const given = await destinationFrom(own.to, context.cwd, known);
  declaredOnly(given.to);
  const { manifest } = loaded;
  const base = loaded.roots.base;
  const early = await writableFirst(given.to, manifest, known, context.cwd);

  const found = await reachExports(loaded, printer, { quiet: markdown, warnings });
  const chosen = await gather(step, loaded, common, context.cwd, {
    paths: positionals,
    since,
    found,
    to: own.to,
    warnings,
  });
  if (chosen === undefined) return canceled(printer);
  const bound = await boundFor(chosen, manifest, own.to, given, known, { base, cwd: context.cwd });
  const { to, checkout, skipped, target } = bound;
  declaredOnly(to);
  const works = found === undefined ? bound.works : inDependencyOrder(bound.works, found, base);
  const targets =
    early ?? (to === undefined ? await writableRegistries(known, context.cwd) : known);
  if (works.length === 0) {
    return report([], new Map(), { dryRun: common.dryRun, to, skipped, warnings, since });
  }
  nameOne(works, to, positionals.length > 0 || target === undefined);

  const how = (alias: string) => intoClone(works, alias, to, context.cwd);
  const namespacesOf = (alias: string) =>
    namespacesIn({
      alias,
      declared: known[alias] as RegistrySource,
      aliases: Object.keys(known),
      cwd: context.cwd,
      how: how(alias),
    });
  const where = await destinationOf(
    step,
    works,
    targets,
    to,
    namespacesOf,
    await savedDefault(known),
  );
  if (where === undefined) return canceled(printer);
  const { open, close } = opener(known, context.cwd, how, await publishWants(works, where, base));
  try {
    return await publishOpened(context, step, parsed, {
      loaded,
      known,
      found,
      works,
      where,
      open,
      to,
      checkout,
      skipped,
      target,
      warnings,
      markdown,
    });
  } finally {
    await close();
  }
}

interface OpenedPublish {
  loaded: Loaded;
  known: Record<string, RegistrySource>;
  found: ReadonlyMap<string, Export> | undefined;
  works: readonly Work[];
  where: Map<Work, { registry: string; namespace: string }>;
  open: (alias: string) => Promise<Published>;
  to: Destination | undefined;
  checkout: { registry: string; at: string } | undefined;
  skipped: readonly Skipped[];
  target: string | undefined;
  warnings: string[];
  markdown: boolean;
}

async function publishOpened(
  context: CommandContext,
  step: Interaction,
  { common, own }: Parsed<Own>,
  state: OpenedPublish,
): Promise<PublishOutcome | typeof STREAMED> {
  const { loaded, known, found, works, where, open, to, checkout, target, markdown } = state;
  const printer = context.printer;
  const base = loaded.roots.base;
  const since = own["changed-since"];

  const taken = await takenBy(
    works,
    async (work) => {
      const alias = (where.get(work) as Destination).registry;
      return { alias, adapter: (await open(alias)).source.adapter };
    },
    found,
    base,
  );
  for (const warning of taken.warnings) printer.warning(warning);
  const warnings = [...state.warnings, ...taken.warnings];
  const outcome = {
    dryRun: common.dryRun,
    to,
    skipped: [...state.skipped, ...taken.skipped],
    warnings,
    since,
  };
  if (taken.works.length === 0) return report([], new Map(), outcome);

  const plannedResult = await planAll(step, taken.works, {
    where,
    open,
    bump: own.bump,
    exact: to?.version,
    force: common.force,
    edgesFor: edgesOf(loaded, found, known, taken.left),
    collectProblems: common.dryRun && markdown ? { cwd: context.cwd } : undefined,
  });
  if (plannedResult === undefined) return canceled(printer);
  const { planned, problems } = plannedResult;
  if (problems.length > 0) {
    context.exit = problemExitCode(problems);
    return report(planned, new Map(), { ...outcome, problems });
  }

  // Only a person at a terminal is asked, and only by a source that records a reason.
  const asks = async (alias: string) =>
    interactive(step) &&
    own.message === undefined &&
    (await open(alias)).source.adapter.capabilities.messages === true;
  const skips =
    to === undefined
      ? undefined
      : { into: to.registry, namespace: to.namespace, skipped: outcome.skipped };
  const sending = await review(context, step, {
    planned,
    open,
    dryRun: common.dryRun,
    asks,
    skipped: skips,
    quiet: markdown,
  });
  if (sending === undefined) return report(planned, new Map(), outcome);

  const sent = await sendPlanned(context, step, sending, {
    open,
    asks,
    message: own.message,
    checkout,
    quiet: markdown,
  });
  if (sent === undefined) return canceled(printer);

  const clashed = await follow(context, loaded, common, sending, unpushed(checkout, known));
  if (!markdown) {
    // A version someone else already serves makes git reject the push.
    if (!clashed) for (const push of sent.pushes) printer.note("next", push);
    // A registry folder is not your user scope; an installed copy it sent from is.
    if (
      !isLocalPath(own.to ?? target ?? "") ||
      sending.some(({ item }) => item.work.row !== undefined)
    ) {
      noteUserScope(printer, common.scope, context.cwd);
    }
  }
  return report(planned, sent.results, { ...outcome, dryRun: false });
}

async function sendPlanned(
  context: CommandContext,
  step: Interaction,
  sending: Sending,
  options: {
    open: (alias: string) => Promise<Published>;
    asks: (alias: string) => Promise<boolean>;
    message: string | undefined;
    checkout: { registry: string; at: string } | undefined;
    quiet: boolean;
  },
): Promise<{ results: Map<string, PublishResult | undefined>; pushes: string[] } | undefined> {
  const results = new Map<string, PublishResult | undefined>();
  const pushes: string[] = [];
  for (const alias of new Set(sending.map((entry) => entry.alias))) {
    const items = sending.filter((entry) => entry.alias === alias).map(({ item }) => item);
    const sent = await sendTo(context.printer, step, alias, items, await options.open(alias), {
      message: options.message,
      asked: await options.asks(alias),
      checkout: alias === options.checkout?.registry ? options.checkout.at : undefined,
      pushes,
      quiet: options.quiet,
    });
    if (sent === "canceled") return undefined;
    results.set(alias, sent);
  }
  return { results, pushes };
}

function problemExitCode(problems: readonly PublishProblem[]): ExitCode {
  if (problems.some((problem) => problem.exitCode === ExitCode.Error)) return ExitCode.Error;
  return problems[0]?.exitCode ?? ExitCode.Error;
}

/** The git checkout a publish wrote into, whose new versions reach no one until git pushes them. */
function unpushed(
  checkout: { registry: string } | undefined,
  known: Record<string, RegistrySource>,
): { registry: string; location: string } | undefined {
  const into = checkout === undefined ? undefined : known[checkout.registry];
  if (checkout === undefined || into === undefined) return undefined;
  return { registry: checkout.registry, location: into.location };
}

/** A canceled run leaves nothing to report, so `--json` prints no data for it. */
function canceled(printer: Printer): typeof STREAMED {
  printer.info("Canceled. Nothing was published.");
  return STREAMED;
}
