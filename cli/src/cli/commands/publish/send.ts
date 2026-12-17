import type { PublishResult } from "#adapter/index.ts";
import { plural } from "#adapter/text.ts";
import type { CommandContext } from "#cli/commands/command.ts";
import type { SendStatus } from "#cli/commands/publish/result.ts";
import type { Sending } from "#cli/commands/publish/review.ts";
import type { Interaction } from "#cli/prompt/interaction.ts";
import { canceled } from "#cli/prompt/model.ts";
import { text } from "#cli/prompt/text.ts";
import { classifyFailure } from "#cli/render/error.ts";
import { trackPublish } from "#cli/telemetry/events.ts";
import { DEFAULT_INTERVAL_WORDS } from "#core/config/model.ts";
import {
  commitAndPush,
  heldUnlisted,
  type Planned,
  type Published,
  refusalOf,
  releaseSubject,
} from "#engine/publish/target.ts";

/** What one send did with one artifact; a refusal keeps the registry's error. */
export type Outcome =
  | { status: Exclude<SendStatus, "refused"> }
  | { status: "refused"; error: Error };

interface SendAll {
  open: (alias: string) => Promise<Published>;
  message: string | undefined;
  asks: (alias: string) => Promise<boolean>;
  /** The registry folder that is a git checkout, and where to `cd` to commit in it. */
  checkout: { registry: string; at: string } | undefined;
  pushes: string[];
}

/**
 * Sends each registry its artifacts. One registry failing whole does not stop the others: its
 * artifacts become its refusals. When nothing landed anywhere, that failure is thrown as it was.
 */
export async function sendAll(
  printer: CommandContext["printer"],
  step: Interaction,
  sending: Sending,
  { open, message, asks, checkout, pushes }: SendAll,
): Promise<Map<Planned, Outcome> | "canceled"> {
  const sent = new Map<Planned, Outcome>();
  let thrown: unknown;
  for (const alias of new Set(sending.map((entry) => entry.alias))) {
    const items = sending.filter((entry) => entry.alias === alias).map(({ item }) => item);
    try {
      const done = await sendTo(printer, step, alias, items, await open(alias), {
        message,
        asked: await asks(alias),
        checkout: alias === checkout?.registry ? checkout.at : undefined,
        pushes,
      });
      if (done === "canceled") return "canceled";
      for (const [item, outcome] of done) sent.set(item, outcome);
    } catch (error) {
      thrown ??= error;
      const refusal = error instanceof Error ? error : new Error(String(error));
      for (const item of items) sent.set(item, { status: "refused", error: refusal });
    }
  }
  const landed = [...sent.values()].some((outcome) => outcome.status !== "refused");
  if (!landed && thrown !== undefined) throw thrown;
  return sent;
}

/** `options.checkout` is where to `cd` to commit, when the registry folder is a git checkout. */
async function sendTo(
  printer: CommandContext["printer"],
  step: Interaction,
  alias: string,
  items: Planned[],
  opened: Published,
  options: {
    message: string | undefined;
    asked: boolean;
    checkout: string | undefined;
    /** Collects the push for a checkout, printed once publish knows git would take it. */
    pushes: string[];
  },
): Promise<Map<Planned, Outcome> | "canceled"> {
  const { adapter, handle } = opened.source;
  if (options.message !== undefined && adapter.capabilities.messages !== true) {
    printer.hint(
      options.checkout !== undefined
        ? "A registry folder keeps no change message, so -m was not used. Put it in your git commit instead."
        : `${alias} keeps no change message, so -m was not used.`,
    );
  }
  const composed = subjectOf(items);
  let written = options.message?.trim() || undefined;
  if (options.asked) {
    const typed = await text(
      {
        message: "What changed?",
        style: printer.errStyle,
        initial: written ?? composed,
        hint: "Type what changed, or press Enter to use this message.",
      },
      step.io,
    );
    if (canceled(typed)) return "canceled";
    written = typed.trim() === composed ? undefined : typed.trim() || undefined;
  }
  const message = written ?? composed;
  // Only a person's own words reach the source; a composed subject would read as their account of the change.
  // `partial` keeps what lands when one artifact is refused; a source that ignores it still throws.
  const published = await handle
    .publish?.(
      items.map((item) => item.input),
      { ...(written === undefined ? {} : { message: written }), review: true, partial: true },
    )
    .catch((error: unknown) => {
      throw heldUnlisted(error, alias, items);
    });
  const outcomes = outcomesOf(published, alias, items);
  const landed = items.filter((item) => outcomes.get(item)?.status !== "refused");
  if (landed.length > 0) {
    trackPublish(
      { location: opened.location, adapter: adapter.id },
      landed.map((item) => item.work),
    );
  }
  printSent(printer, alias, items, outcomes, published);
  if (landed.length === 0) return outcomes;
  if (options.checkout !== undefined) options.pushes.push(commitAndPush(message, options.checkout));
  else if (published?.summary === undefined) {
    printer.note(
      "when",
      `background jobs within ${DEFAULT_INTERVAL_WORDS}, projects on \`aireg update\``,
    );
  }
  return outcomes;
}

function outcomesOf(
  published: PublishResult | undefined,
  alias: string,
  items: readonly Planned[],
): Map<Planned, Outcome> {
  const refused = new Map((published?.refused ?? []).map((each) => [each.index, each.error]));
  const held = new Set((published?.held ?? []).map((each) => each.index));
  const unchanged = new Set(published?.unchangedAt ?? []);
  const outcomes = new Map<Planned, Outcome>();
  for (const [at, item] of items.entries()) {
    const error = refused.get(at);
    if (error !== undefined)
      outcomes.set(item, { status: "refused", error: refusalOf(error, alias, item) });
    else if (held.has(at)) outcomes.set(item, { status: "held" });
    else if (published?.unchanged === true || unchanged.has(at))
      outcomes.set(item, { status: "unchanged" });
    else outcomes.set(item, { status: "published" });
  }
  return outcomes;
}

/** The source's own summary when all landed; otherwise a count, then each refusal as `aireg` reports a failure. */
function printSent(
  printer: CommandContext["printer"],
  alias: string,
  items: readonly Planned[],
  outcomes: ReadonlyMap<Planned, Outcome>,
  published: PublishResult | undefined,
): void {
  const refusals = items.flatMap((item) => {
    const outcome = outcomes.get(item);
    return outcome?.status === "refused" ? [{ item, error: outcome.error }] : [];
  });
  const landed = items.length - refusals.length;
  if (refusals.length === 0) {
    const what = items.length === 1 ? items[0]?.work.name : plural(items.length, "artifact");
    printer.success(published?.summary ?? `Published ${what} to ${alias}.`);
  } else if (landed > 0) {
    printer.success(`Published ${landed} of ${plural(items.length, "artifact")} to ${alias}.`);
  }
  if (landed > 0) for (const note of published?.notes ?? []) printer.info(`  ${note}`);
  for (const { item, error } of refusals) {
    const { code, message, hint, trace } = classifyFailure(error);
    printer.error(`${item.work.name} was not published: ${message}`);
    printer.field("code", code);
    if (hint !== undefined) printer.hint(hint);
    if (trace !== undefined) printer.field("trace", trace);
  }
}

function subjectOf(items: readonly Planned[]): string {
  return releaseSubject(
    items.map((item) => ({
      name: item.work.name,
      version: item.version,
      first: item.from === undefined,
    })),
  );
}
