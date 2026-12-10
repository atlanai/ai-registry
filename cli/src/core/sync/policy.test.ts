import { describe, expect, test } from "vitest";
import type { Step, StepPolicy } from "#core/config/model.ts";
import { operation, policyOf } from "./policy.ts";

const step = (kind: string, policy: StepPolicy): Step => ({
  name: kind,
  kind,
  needs: [],
  root: "/home",
  select: [],
  policy,
  extra: {},
});

describe("sync policy", () => {
  test("lets first publishes of local work follow publish when no adopt step is declared", () => {
    const policy = policyOf([step("pull", "on"), step("publish", "on")]);
    expect(policy.adopt).toBeUndefined();
    expect(operation("adopt", policy)).toBe("publish");
    expect(operation("adopt", policyOf([step("publish", "report")]))).toBe("report");
  });

  test("gives first publishes their own axis, apart from edits", () => {
    const off = policyOf([step("publish", "on"), step("adopt", "off")]);
    expect(operation("adopt", off)).toBe("ignore");
    expect(operation("publish", off)).toBe("publish");
    const apply = policyOf([step("publish", "report"), step("adopt", "on")]);
    expect(operation("adopt", apply)).toBe("publish");
    expect(operation("publish", apply)).toBe("report");
    expect(operation("adopt", policyOf([step("adopt", "report")]))).toBe("report");
  });

  test("leaves claiming off unless a claim step asks for it", () => {
    expect(policyOf([step("pull", "on")]).claim).toBeUndefined();
    expect(policyOf([step("pull", "on"), step("claim", "on")]).claim).toBe("on");
  });

  const edited = { base: "sha256:a", local: "sha256:b", upstream: "sha256:c" };
  test.each([
    ["edited on both sides, with supersede on", "publish", "on", edited],
    ["edited on both sides, with no supersede step", "attention", undefined, edited],
    ["edited on both sides, with supersede reporting", "attention", "report", edited],
    ["edited on both sides, with supersede off", "attention", "off", edited],
    ["deleted here", "attention", "on", { ...edited, local: undefined }],
    ["deleted from the registry", "attention", "on", { ...edited, upstream: undefined }],
    ["changed only in the registry", "attention", "on", { ...edited, local: "sha256:a" }],
    ["without a base", "attention", "on", { ...edited, base: undefined }],
    ["without digests", "attention", "on", undefined],
  ] as const)("settles a conflict %s as %s", (_, expected, supersede, digests) => {
    const steps = [step("publish", "on"), ...(supersede ? [step("supersede", supersede)] : [])];
    expect(operation("conflict", policyOf(steps), digests)).toBe(expected);
  });
});
