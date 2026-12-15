import type { Plan } from "#core/plan/model.ts";

export function emptyPlan(): Plan {
  return {
    actions: [],
    unchanged: [],
    warnings: [],
    incompatible: [],
    rewritten: [],
    clashes: [],
    renamed: [],
    neededBy: {},
    pruned: [],
    unresolved: [],
    withheld: [],
    unlisted: [],
    untrusted: [],
    conflicts: [],
  };
}
