import type { PublishResult } from "#adapter/index.ts";
import type { Parsed } from "#cli/options/parse.ts";
import type { Printer } from "#core/term/printer.ts";
import { changesJson } from "#engine/publish/changes.ts";
import type { Skipped } from "#engine/publish/exports.ts";
import type { Destination, Planned } from "#engine/publish/target.ts";
import { formatPublishMarkdown } from "./markdown.ts";
import type { Own } from "./options.ts";
import {
  artifactEntryKey,
  type PublishOutcome,
  type PublishProblem,
  type PublishReport,
} from "./result.ts";
import { describeSkip, type Sending } from "./review.ts";

interface Outcome {
  dryRun: boolean;
  /** Absent when each artifact goes where it came from. */
  to: Destination | undefined;
  skipped: readonly Skipped[];
  warnings?: readonly string[] | undefined;
  problems?: readonly PublishProblem[] | undefined;
  since?: string | undefined;
}

export function report(
  planned: Sending,
  results: ReadonlyMap<string, PublishResult | undefined>,
  outcome: Outcome,
): PublishOutcome {
  const { dryRun, to, skipped, warnings = [], problems = [], since } = outcome;
  const target = to === undefined ? null : { registry: to.registry, namespace: to.namespace };
  const unchanged: string[] = [];
  const artifacts = planned.map(({ alias, item }) => {
    const result = results.get(alias);
    if (item.same) {
      unchanged.push(artifactEntryKey(alias, item.namespace, item.work.kind, item.work.name));
    }
    // `digest` leaves out the version, so two dry runs agree exactly when the content does.
    return {
      name: item.work.name,
      kind: item.work.kind,
      registry: alias,
      namespace: item.namespace,
      from: item.from ?? null,
      version: item.version,
      digest: item.input.contentId,
      belowLatest: item.belowLatest,
      published: !item.same && results.has(alias) && result?.unchanged !== true,
      dependsOn: (item.input.relationships ?? []).map(({ to }) => ({ to })),
      ...withheldOf(item),
      ...filesOf(item),
      ...changesJson(item.changes),
    };
  });
  return {
    data: { dryRun, target, artifacts, skipped: [...skipped] },
    unchanged,
    warnings: [...warnings],
    problems: [...problems],
    since,
  };
}

/** Tells a held-back version apart from a missing one. */
function withheldOf(item: Planned): Pick<PublishReport["artifacts"][number], "withheld"> {
  const held = item.withheld;
  if (held === undefined) return {};
  return {
    withheld: {
      version: held.version,
      status: held.status,
      ...(held.reason === undefined ? {} : { reason: held.reason }),
    },
  };
}

function filesOf(item: Planned): { files?: string[] } {
  const { files } = item.input;
  return item.work.kind === "agent" && files.length > 1
    ? { files: files.map((file) => file.path) }
    : {};
}

/** Prints the Markdown report when requested; text mode printed as it went, leaving only empty runs. */
export function renderPublish(
  outcome: PublishOutcome,
  printer: Printer,
  parsed: Parsed<Own>,
): void {
  if (parsed.own.format === "markdown") {
    printer.info(formatPublishMarkdown(outcome));
    return;
  }
  const result = outcome.data;
  if (result.artifacts.length > 0) return;
  printer.info(printer.style.dim("Nothing to publish."));
  const namespace = result.target?.namespace ?? "";
  for (const skip of result.skipped) printer.info(describeSkip(skip, namespace));
}
