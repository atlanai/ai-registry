import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Ajv2020, type SchemaObject } from "ajv/dist/2020.js";
import { describe, expect } from "vitest";
import { OUTPUT_SCHEMAS } from "#test/contract/output/kit.ts";
import { test as base } from "#test/kit/fixtures.ts";
import { writeManifestIn } from "#test/kit/scope.ts";
import { skillBody } from "#test/kit/spec-root.ts";

const SKILLS = ["lint", "taken", "clash", "review"];

/** A refused publish still prints `data`, so it holds to the schema a successful one does. */
function schemaErrors(data: unknown): string {
  const document = JSON.parse(
    readFileSync(join(OUTPUT_SCHEMAS, "publish.json"), "utf8"),
  ) as SchemaObject;
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  ajv.addSchema(document);
  const validate = ajv.getSchema(`${document.$id as string}#/$defs/publish`);
  if (validate === undefined) return "no publish schema";
  return validate(data) ? "" : ajv.errorsText(validate.errors);
}

// Refuses `taken` as a version it already holds and `clash` for a reason only the source knows,
// holds `review` for review, and publishes the rest. With LEGACY set it ignores `partial`.
const ADAPTER = `
const refusal = (message, extra) =>
  Object.assign(new Error(message), { name: "AdapterError", adapter: "partial", failure: "conflict", ...extra });
const refusals = {
  taken: () => refusal("taken@0.1.0 is already published.", { artifact: "taken" }),
  clash: () => refusal("The registry refused clash.", {
    hint: "Ask the registry's operator about this trace.",
    problem: { type: "about:blank", title: "Conflict", status: 409, code: "conflict", trace_id: "trace-0001" },
  }),
};
export default {
  id: "partial",
  displayName: "Partial", protocol: 1, artifactKinds: ["skill"],
  publishKinds: ["skill"],
  dispatch: { hosts: ["partial.example"] },
  capabilities: { publish: true },
  connect: async () => ({
    resolve: async () => ({ artifacts: [] }),
    fetch: async () => new Uint8Array(),
    publish: async (inputs, options) => {
      const refused = [];
      const held = [];
      for (const [index, input] of inputs.entries()) {
        const refuse = refusals[input.name];
        if (refuse !== undefined) refused.push({ index, error: refuse() });
        else if (input.name === "review") held.push({ index, reason: "awaits review" });
      }
      if ((process.env.LEGACY === "1" || !options.partial) && refused.length > 0) throw refused[0].error;
      return { refused, held };
    },
    close: async () => {},
  }),
};
`;

const test = base.extend("hosted", { auto: true }, async ({ home: { dir: home }, project }) => {
  const adapter = join(home, "partial.mjs");
  await mkdir(join(home, ".aireg"), { recursive: true, mode: 0o700 });
  await writeFile(adapter, ADAPTER);
  await writeFile(
    join(home, ".aireg", "config.yml"),
    `schemaVersion: 1\nrevision: 0\nadapters:\n  partial: ${adapter}\naccounts: []\njobs: []\n`,
  );
  for (const name of SKILLS) {
    await mkdir(join(project, ".claude", "skills", name), { recursive: true });
    await writeFile(
      join(project, ".claude", "skills", name, "SKILL.md"),
      skillBody(name, `Does ${name}.`),
    );
  }
  const exports = (names: readonly string[]) =>
    writeManifestIn(
      project,
      `registries:
  hosted:
    source: https://partial.example
    adapter: partial
exports:
${names.map((name) => `  - .claude/skills/${name}`).join("\n")}
publish:
  to: hosted/eng
`,
    );
  await exports(SKILLS);
  return exports;
});

interface Envelope {
  ok: boolean;
  data?: {
    artifacts: { name: string; published: boolean; status?: string }[];
    refused: { name: string; code: string; message: string; hint?: string; trace?: string }[];
  };
  error?: { code: string; message: string; hint?: string; trace?: string };
}

describe("a publish a registry partly refuses", () => {
  test("reports what landed and each refusal, and fails", async ({ aireg }) => {
    const sent = await aireg(["publish", "--yes", "--json"]);
    expect(sent.code).toBe(1);
    const { ok, data, error } = JSON.parse(sent.stdout) as Envelope;
    expect(ok).toBe(false);
    expect(schemaErrors(data)).toBe("");
    expect(data?.artifacts.map(({ name, published, status }) => [name, published, status])).toEqual(
      [
        ["lint", true, "published"],
        ["taken", false, "refused"],
        ["clash", false, "refused"],
        ["review", true, "held"],
      ],
    );
    expect(data?.refused).toEqual([
      expect.objectContaining({
        name: "taken",
        code: "conflict",
        message: "taken@0.1.0 is already published.",
        hint: expect.stringContaining("a published version is never rewritten"),
      }),
      expect.objectContaining({
        name: "clash",
        code: "conflict",
        message: "The registry refused clash.",
        hint: "Ask the registry's operator about this trace.",
        trace: "trace-0001",
      }),
    ]);
    expect(error).toEqual({
      code: "conflict",
      message: "2 artifacts of 4 were not published: taken, clash.",
    });
  });

  test("names the refused artifact, its reason and trace, in text", async ({ aireg }) => {
    const sent = await aireg(["publish", "--yes"]);
    expect(sent.code).toBe(1);
    const said = sent.stdout + sent.stderr;
    expect(said).toContain("Published 2 of 4 artifacts to hosted.");
    expect(said).toContain("clash was not published: The registry refused clash.");
    expect(said).toMatch(/trace:\s+trace-0001/);
  });

  test("keeps one refusal's hint and trace in the error, as a lone failure", async ({
    aireg,
    hosted,
  }) => {
    await hosted(["clash"]);
    const sent = await aireg(["publish", "--yes", "--json"]);
    expect(sent.code).toBe(1);
    const { data, error } = JSON.parse(sent.stdout) as Envelope;
    expect(data?.refused).toHaveLength(1);
    expect(error).toEqual({
      code: "conflict",
      message: "clash was not published: The registry refused clash.",
      hint: "Ask the registry's operator about this trace.",
      adapter: "partial",
      trace: "trace-0001",
    });
  });

  test("reports a source that ignores `partial` as the one failure it threw", async ({ aireg }) => {
    const sent = await aireg(["publish", "--yes", "--json"], { env: { LEGACY: "1" } });
    expect(sent.code).toBe(1);
    const envelope = JSON.parse(sent.stdout) as Envelope;
    expect(envelope.data).toBeUndefined();
    expect(envelope.error).toMatchObject({
      code: "conflict",
      message: "taken@0.1.0 is already published.",
    });
  });
});
