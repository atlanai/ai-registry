import { describe, expect, test } from "vitest";
import { classify, type SyncOutcome } from "./decide.ts";
import type { Scan } from "./scan.ts";
import type { ScopeWork } from "./work.ts";

const job: ScopeWork = {
  id: "job_skills",
  root: "/home",
  scope: "user",
  account: "acc_1",
  policy: { pull: "on", publish: "on", delete: "on" },
  steps: [],
};

function outcomeFor(outcomes: ReadonlyMap<string, SyncOutcome>, kind: string, artifact: string) {
  return [...outcomes.values()].find((item) => item.kind === kind && item.artifact === artifact);
}

describe("classify across registries", () => {
  test("leaves a name whose lock row another registry owns to that registry's job", () => {
    const served = {
      name: "shared/evals",
      kind: "skill",
      source: "second",
      path: "artifacts/shared/skill/evals",
      disposition: "archive",
      digests: { base: "sha256:a", local: undefined, upstream: "sha256:a" },
    };
    const shared = {
      items: [served],
      local: [],
      undeclared: [],
      publisher: new Map(),
      pinned: {
        version: 1,
        registries: {},
        artifacts: { "shared/evals": { registry: "first" } },
      },
      acquired: [],
    } as unknown as Scan;
    const { outcomes, mutates } = classify({
      scan: shared,
      job,
      registry: "second",
      scoped: undefined,
      mode: "sync",
      overrides: new Map(),
    });
    expect(outcomeFor(outcomes, "skill", "shared/evals")).toBeUndefined();
    expect(mutates).toBe(false);
  });
});

describe("taking the registry's side", () => {
  const item = (name: string, disposition: string, upstream: string | undefined) => ({
    name,
    kind: "skill",
    source: "acme",
    path: `artifacts/ws/skill/${name}`,
    disposition,
    digests: { base: undefined, local: undefined, upstream },
  });

  test("removes what the registry deleted, and leaves one it would not serve a pull", () => {
    const taken = {
      items: [item("gone", "pull-delete", undefined), item("held", "unavailable", undefined)],
      local: [],
      undeclared: [],
      publisher: new Map(),
      pinned: { version: 1, registries: {}, artifacts: {} },
      acquired: [],
    } as unknown as Scan;
    const overrides = new Map([
      ["skill:gone", "pull" as const],
      ["skill:held", "pull" as const],
    ]);
    const { outcomes } = classify({
      scan: taken,
      job,
      registry: "acme",
      scoped: undefined,
      mode: "sync",
      overrides,
    });
    expect(outcomeFor(outcomes, "skill", "gone")?.operation).toBe("remove-local");
    expect(outcomeFor(outcomes, "skill", "held")?.operation).toBe("pull");
  });
});
