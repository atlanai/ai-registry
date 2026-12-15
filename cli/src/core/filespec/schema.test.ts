import type { SchemaObject } from "ajv/dist/2020.js";
import { describe, expect } from "vitest";
import skill from "#schema/kinds/skill.json" with { type: "json" };
import { test } from "#test/kit/fixtures.ts";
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
