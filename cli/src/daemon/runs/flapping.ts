import {
  isFailed,
  isInterrupted,
  isTerminal,
  RunErrorCode,
  type RunEvent,
  RunEventType,
  type RunRecord,
} from "#core/run/model.ts";
import type { RunStore } from "#core/run/store.ts";
import {
  artifactKey,
  type Direction,
  directionOf,
  type Hold,
  type Holds,
} from "#engine/sync/decide.ts";

/** Runs that count, this one included: an add, a removal and the add again hold the fourth. */
const FLAP_WINDOW = 4;

/** Failed and interrupted runs are passed over, so a few more are read than counted. */
const LOOKBACK = 12;

interface Step extends Hold {
  held: boolean;
}

/**
 * Items this run of a job must not move again: the last three runs moved each one back and forth
 * over the same bytes, or the last run held it and this one would make the same change.
 */
export function flapHolds(store: RunStore, run: RunRecord): Holds {
  if (run.jobId === undefined) return new Map();
  const counted: RunRecord[] = [];
  for (const past of store.list({ jobId: run.jobId, limit: LOOKBACK })) {
    if (past.id === run.id || !isTerminal(past.state)) continue;
    // An edited job is a new question, so its history starts again.
    if (past.configRevision !== run.configRevision) break;
    if (isFailed(past.state) || isInterrupted(past.state)) continue;
    counted.push(past);
    if (counted.length === FLAP_WINDOW - 1) break;
  }
  return holdsIn(counted.map((past) => stepsIn(store.events(past.id))));
}

/** Newest run first. */
function holdsIn(history: readonly ReadonlyMap<string, Step>[]): Holds {
  const holds = new Map<string, Hold>();
  const [latest, ...older] = history;
  for (const [key, step] of latest ?? []) {
    if (step.held) holds.set(key, { direction: step.direction, content: step.content });
    else if (flipped(key, step, older)) {
      holds.set(key, { direction: opposite(step.direction), content: step.content });
    }
  }
  return holds;
}

function flipped(key: string, latest: Step, older: readonly ReadonlyMap<string, Step>[]): boolean {
  if (older.length < FLAP_WINDOW - 2) return false;
  let expected = latest.direction;
  for (const run of older) {
    expected = opposite(expected);
    const step = run.get(key);
    if (step === undefined || step.held) return false;
    if (step.direction !== expected || step.content !== latest.content) return false;
  }
  return true;
}

function opposite(direction: Direction): Direction {
  return direction === "add" ? "remove" : "add";
}

/** Each item's add, removal or hold in one run, by `artifactKey`. */
function stepsIn(events: readonly RunEvent[]): Map<string, Step> {
  const steps = new Map<string, Step>();
  for (const event of events) {
    if (event.eventType !== RunEventType.ItemSettled) continue;
    if (event.artifact === undefined || event.kind === undefined) continue;
    const { content, held } = (event.data ?? {}) as { content?: unknown; held?: unknown };
    if (typeof content !== "string") continue;
    const holding = event.errorCode === RunErrorCode.Flapping;
    const named = holding ? held : event.operation;
    const direction = directionOf(typeof named === "string" ? named : undefined);
    if (direction === undefined || (!holding && event.outcome !== "changed")) continue;
    steps.set(artifactKey(event.kind, event.artifact), { direction, content, held: holding });
  }
  return steps;
}
