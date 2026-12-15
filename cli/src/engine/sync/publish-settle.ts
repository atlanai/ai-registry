import { isAdapterError } from "#adapter/index.ts";
import { failureCode, type ItemOutcome, RunErrorCode } from "#core/run/model.ts";
import { artifactKey, itemData, type SyncExecutionHooks, type SyncOutcome } from "./decide.ts";

export interface PublishTally {
  /** Staged and handed to the adapter. */
  attempted: ReadonlySet<string>;
  published: ReadonlySet<string>;
  archived?: ReadonlySet<string>;
  refusals: ReadonlyMap<string, unknown>;
  /** Already held by the source and not live yet, with why. */
  holds?: ReadonlyMap<string, string>;
  /** Recorded as published, though the source already held these bytes and wrote nothing. */
  unchanged?: ReadonlySet<string>;
}

// Each publish settles once known; one the rebased plan did not send, or the source holds,
// needs a person. Returns each outcome by `artifactKey`, which the run's counts follow.
export function settlePublished(
  deferred: readonly SyncOutcome[],
  tally: PublishTally,
  batchError: unknown,
  hooks: SyncExecutionHooks,
): Map<string, ItemOutcome> {
  const settled = new Map<string, ItemOutcome>();
  for (const item of deferred) {
    const reason = tally.holds?.get(item.artifact);
    if (reason !== undefined) {
      settled.set(artifactKey(item.kind, item.artifact), "attention");
      hooks.item(
        item.artifact,
        "publishing",
        {
          outcome: "attention",
          kind: item.kind,
          disposition: item.disposition,
          operation: item.operation,
          errorCode: RunErrorCode.InReview,
          retryable: false,
        },
        itemData(item, reason),
      );
      continue;
    }
    const landed =
      tally.published.has(item.artifact) || tally.archived?.has(item.artifact) === true;
    const error = tally.refusals.has(item.artifact)
      ? tally.refusals.get(item.artifact)
      : attemptedError(tally, item.artifact, batchError);
    const failed = !landed && error !== undefined;
    // A send the source already held wrote nothing, so a job that keeps sending it backs off.
    const outcome = settledOutcome(landed, failed, tally.unchanged?.has(item.artifact) === true);
    settled.set(artifactKey(item.kind, item.artifact), outcome);
    // A code alone cannot say why the registry refused this one; the adapter's message can.
    hooks.item(
      item.artifact,
      item.operation === "archive" ? "archiving" : "publishing",
      {
        outcome,
        kind: item.kind,
        disposition: item.disposition,
        operation: item.operation,
        ...(failed ? failureCode(error) : {}),
      },
      itemData(item, failed && isAdapterError(error) ? error.message : undefined),
    );
  }
  return settled;
}

function attemptedError(tally: PublishTally, artifact: string, batchError: unknown): unknown {
  return tally.attempted.has(artifact) ? batchError : undefined;
}

function settledOutcome(landed: boolean, failed: boolean, unchanged: boolean): ItemOutcome {
  if (landed) return unchanged ? "unchanged" : "changed";
  return failed ? "failed" : "attention";
}
