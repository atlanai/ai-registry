import { AsyncLocalStorage } from "node:async_hooks";
import type { RunAttribution } from "#adapter/index.ts";
import type { Step } from "#core/config/model.ts";
import type { RunRecord } from "./model.ts";

const current = new AsyncLocalStorage<RunAttribution>();

/** Runs `work` with every source it connects told which run it serves. */
export function withRun<T>(run: RunAttribution, work: () => T): T {
  return current.run(run, work);
}

export function currentRun(): RunAttribution | undefined {
  return current.getStore();
}

/** A run id is `run_<uuid>`, so its hex is a W3C trace id that leads a server's trace back here. */
export function attributionOf(
  run: Pick<RunRecord, "id" | "trigger">,
  steps: readonly Pick<Step, "kind">[],
): RunAttribution {
  return {
    trigger: run.trigger,
    steps: [...new Set(steps.map(({ kind }) => kind))],
    traceId: run.id.replace(/^run_/, "").replaceAll("-", ""),
  };
}
