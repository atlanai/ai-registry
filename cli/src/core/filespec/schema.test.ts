import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SchemaObject } from "ajv/dist/2020.js";
import { describe, expect } from "vitest";
import skill from "#schema/kinds/skill.json" with { type: "json" };
import { test } from "#test/kit/fixtures.ts";
import { kindsOf, manifestProblems } from "./kind-manifests.ts";
import { check, prepareManifest } from "./schema.ts";

const custom = () => ({
  ...skill,
  $id: "kinds/custom.json",
  title: "custom",
  required: ["mode", "values"],
  properties: {
    mode: { const: "safe" },
    values: { type: "array", minItems: 1, items: { $ref: "#/$defs/value" } },
  },
  $defs: { value: { type: "integer", minimum: 1 } },
  allOf: JSON.parse(`[
    {"if": {"properties": {"mode": {"const": "safe"}}},
     "then": {"properties": {"values": {"maxItems": 2}}}}
  ]`) as SchemaObject[],
});

describe("Draft 2020-12 kind validation", () => {
  test("reports invalid manifest shape, malformed schemas and unresolved refs", async ({ tmp }) => {
    await expect(prepareManifest(tmp, {})).rejects.toThrow("not a kind manifest");
    await expect(prepareManifest(tmp, { ...custom(), required: 1 })).rejects.toThrow();
    await expect(
      prepareManifest(tmp, { ...custom(), properties: { mode: { $ref: "missing.json" } } }),
    ).rejects.toThrow("missing");
    await expect(
      prepareManifest(tmp, {
        ...custom(),
        properties: { mode: { $ref: "https://example.invalid/schema.json" } },
      }),
    ).rejects.toThrow("external schema");
    await expect(
      prepareManifest(tmp, { ...custom(), properties: { mode: { $ref: "../../outside.json" } } }),
    ).rejects.toThrow();
    await expect(prepareManifest(tmp, { ...custom(), $async: true })).rejects.toThrow(
      "asynchronous",
    );
    await mkdir(join(tmp, "kinds"));
    await writeFile(join(tmp, "outside.json"), "true");
    await symlink(join(tmp, "outside.json"), join(tmp, "kinds", "linked.json"));
    await expect(
      prepareManifest(tmp, { ...custom(), properties: { mode: { $ref: "linked.json" } } }),
    ).rejects.toThrow();
  });

  test("reports served manifest errors instead of crashing or silently accepting them", async ({
    tmp,
  }) => {
    await mkdir(join(tmp, "kinds"));
    await writeFile(
      join(tmp, "registry.json"),
      JSON.stringify({ kinds: [{ name: "custom", manifest_url: "kinds/custom.json" }] }),
    );
    await writeFile(
      join(tmp, "kinds", "custom.json"),
      JSON.stringify({ ...custom(), properties: { mode: { $ref: "missing.json" } } }),
    );
    expect(await kindsOf(tmp)).toEqual({});
    expect(await manifestProblems(tmp)).toEqual([
      { path: "kinds/custom.json", message: expect.stringContaining("missing") },
    ]);
  });
});

describe("kind patterns", () => {
  const named = (pattern: string) => ({
    ...custom(),
    required: ["name"],
    properties: { name: { type: "string", pattern } },
    patternProperties: { [pattern]: { type: "string" } },
  });

  test("match in time linear in the value, even when a backtracking engine would not", async ({
    tmp,
  }) => {
    // Each extra "a" doubles a backtracking engine's time on this pattern.
    const schema = named("^(a+)+$");
    await prepareManifest(tmp, schema);
    const value = { name: `${"a".repeat(24)}!` };
    const start = performance.now();
    const problems = check(schema, value);
    expect(performance.now() - start).toBeLessThan(200);
    expect(problems).toEqual([`\`name\` "${value.name}" does not match ^(a+)+$`]);
    expect(check(schema, { name: "a".repeat(24) })).toEqual([]);
  });
});
