import { plural } from "#adapter/text.ts";
import type { PublishReport, RefusedArtifact, SendStatus } from "#cli/commands/publish/result.ts";
import { classifyFailure } from "#cli/render/error.ts";
import { ErrorCode } from "#core/errors.ts";
import type { JsonError, Printer } from "#core/term/printer.ts";
import { changesJson } from "#engine/publish/changes.ts";
import type { Skipped } from "#engine/publish/exports.ts";
import type { Destination, Planned } from "#engine/publish/target.ts";
import { describeSkip, type Sending } from "./review.ts";
import type { Outcome } from "./send.ts";

interface Run {
  dryRun: boolean;
  /** Absent when each artifact goes where it came from. */
  to: Destination | undefined;
  skipped: readonly Skipped[];
}

export function report(
  planned: Sending,
  sent: ReadonlyMap<Planned, Outcome>,
  run: Run,
): PublishReport {
  const { dryRun, to, skipped } = run;
  const target = to === undefined ? null : { registry: to.registry, namespace: to.namespace };
  const refused: RefusedArtifact[] = [];
  const artifacts = planned.map(({ alias, item }) => {
    const done = sent.get(item);
    if (done?.status === "refused") refused.push(refusedOf(alias, item, done.error));
    const status = statusOf(item, done, dryRun);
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
      published: status === "published" || status === "held",
      ...(status === undefined ? {} : { status }),
      dependsOn: (item.input.relationships ?? []).map(({ to }) => ({ to })),
      ...withheldOf(item),
      ...filesOf(item),
      ...changesJson(item.changes),
    };
  });
  return { dryRun, target, artifacts, skipped: [...skipped], refused };
}

/** An artifact already at this version was not sent, and stays as it was. */
function statusOf(
  item: Planned,
  done: Outcome | undefined,
  dryRun: boolean,
): SendStatus | undefined {
  if (dryRun) return undefined;
  return done?.status ?? (item.same ? "unchanged" : undefined);
}

function refusedOf(alias: string, item: Planned, error: Error): RefusedArtifact {
  const { code, message, hint, adapter, trace } = classifyFailure(error);
  return {
    name: item.work.name,
    kind: item.work.kind,
    registry: alias,
    namespace: item.namespace,
    version: item.version,
    code,
    message,
    ...(hint === undefined ? {} : { hint }),
    ...(adapter === undefined ? {} : { adapter }),
    ...(trace === undefined ? {} : { trace }),
  };
}

/** The code a refused publish exits with: the refusals' own when they share one. */
export function refusalCode(result: PublishReport): ErrorCode | undefined {
  const [first] = result.refused;
  if (first === undefined) return undefined;
  return result.refused.every((each) => each.code === first.code) ? first.code : ErrorCode.Error;
}

/** The `error` a refused publish reports beside its data: one refusal as it is, several counted. */
export function refusalSummary(result: PublishReport): JsonError | undefined {
  const [first, ...more] = result.refused;
  const code = refusalCode(result);
  if (first === undefined || code === undefined) return undefined;
  const { message, hint, adapter, trace } = first;
  if (more.length === 0) {
    return {
      code,
      message: `${first.name} was not published: ${message}`,
      ...(hint === undefined ? {} : { hint }),
      ...(adapter === undefined ? {} : { adapter }),
      ...(trace === undefined ? {} : { trace }),
    };
  }
  const sent = result.artifacts.filter((each) => each.status !== undefined).length;
  const names = result.refused.map((each) => each.name).join(", ");
  return {
    code,
    message: `${plural(result.refused.length, "artifact")} of ${sent} were not published: ${names}.`,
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

/** The plan and each send were printed as they happened, so only an empty run is left to say. */
export function renderPublish(result: PublishReport, printer: Printer): void {
  if (result.artifacts.length > 0) return;
  printer.info(printer.style.dim("Nothing to publish."));
  const namespace = result.target?.namespace ?? "";
  for (const skip of result.skipped) printer.info(describeSkip(skip, namespace));
}
