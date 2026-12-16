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
import {
  refusalCode,
  refusalSummary,
  renderPublish,
  report,
} from "#cli/commands/publish/render.ts";
import type { PublishReport } from "#cli/commands/publish/result.ts";
import { review } from "#cli/commands/publish/review.ts";
import { sendAll } from "#cli/commands/publish/send.ts";
import { PUBLISH_COMMAND } from "#cli/commands/publish/spec.ts";
import { type Parsed, parse } from "#cli/options/parse.ts";
import { defaultIo } from "#cli/prompt/ask.ts";
import { interaction, interactive } from "#cli/prompt/interaction.ts";
import { noteUserScope } from "#cli/render/where.ts";
import { exitCodeFor } from "#core/errors.ts";
import type { RegistrySource } from "#core/manifest/model.ts";
import type { Printer } from "#core/term/printer.ts";
import { knownRegistries } from "#engine/address/registries.ts";
import { inDependencyOrder, publishWants, takenBy } from "#engine/publish/exports.ts";
import { type Destination, namespacesIn, writableRegistries } from "#engine/publish/target.ts";
import { load } from "#engine/scope/load.ts";
import type { CommandContext } from "./command.ts";
import { defineCommand, STREAMED } from "./define.ts";

export const { run } = defineCommand({
  spec: PUBLISH_COMMAND,
  parse: (argv): Parsed<Own> => parse<Own>(argv, PUBLISH_COMMAND),
  run: publish,
  text: renderPublish,
  // A refusal keeps what landed in `data` and says what failed in `error`, as one failure would.
  ok: (result) => result.refused.length === 0,
  error: refusalSummary,
});

async function publish(
  { positionals, common, own }: Parsed<Own>,
  context: CommandContext,
): Promise<PublishReport | typeof STREAMED> {
  const printer = context.printer;
  const step = interaction(printer, defaultIo(), common.yes);
  const loaded = await load(common, context.cwd, "user");
  const known = { ...(await knownRegistries(common, context.cwd)) };
  const declaredOnly = (destination: Destination | undefined) =>
    refuseUndeclared(destination, known, loaded);
  const given = await destinationFrom(own.to, context.cwd, known);
  declaredOnly(given.to);
  const { manifest } = loaded;
  const base = loaded.roots.base;
  const early = await writableFirst(given.to, manifest, known, context.cwd);

  const found = await reachExports(loaded, printer);
  const chosen = await gather(step, loaded, common, context.cwd, {
    paths: positionals,
    since: own["changed-since"],
    found,
    to: own.to,
  });
  if (chosen === undefined) return canceled(printer);
  const bound = await boundFor(chosen, manifest, own.to, given, known, { base, cwd: context.cwd });
  const { to, checkout, skipped, target } = bound;
  declaredOnly(to);
  const works = found === undefined ? bound.works : inDependencyOrder(bound.works, found, base);
  const targets =
    early ?? (to === undefined ? await writableRegistries(known, context.cwd) : known);
  if (works.length === 0) return report([], new Map(), { dryRun: common.dryRun, to, skipped });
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
    const outcome = { dryRun: common.dryRun, to, skipped: [...skipped, ...taken.skipped] };
    if (taken.works.length === 0) return report([], new Map(), outcome);

    const planned = await planAll(step, taken.works, {
      where,
      open,
      bump: own.bump,
      exact: to?.version,
      force: common.force,
      edgesFor: edgesOf(loaded, found, known, taken.left),
    });
    if (planned === undefined) return canceled(printer);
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
    });
    if (sending === undefined) return report(planned, new Map(), outcome);

    const pushes: string[] = [];
    const sent = await sendAll(printer, step, sending, {
      open,
      message: own.message,
      asks,
      checkout,
      pushes,
    });
    if (sent === "canceled") return canceled(printer);
    const landed = sending.filter(({ item }) => sent.get(item)?.status !== "refused");
    const clashed = await follow(context, loaded, common, landed, unpushed(checkout, known));
    // A version someone else already serves makes git reject the push.
    if (!clashed) for (const push of pushes) printer.note("next", push);
    // A registry folder is not your user scope; an installed copy it sent from is.
    if (
      !isLocalPath(own.to ?? target ?? "") ||
      sending.some(({ item }) => item.work.row !== undefined)
    ) {
      noteUserScope(printer, common.scope, context.cwd);
    }
    const result = report(planned, sent, { ...outcome, dryRun: false });
    const code = refusalCode(result);
    if (code !== undefined) context.exit = exitCodeFor(code);
    return result;
  } finally {
    await close();
  }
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
