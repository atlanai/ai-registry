import { readdirSync, readFileSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { Ajv2020, type SchemaObject } from "ajv/dist/2020.js";
import draft07 from "ajv/dist/refs/json-schema-draft-07.json" with { type: "json" };
import { describe, expect, test } from "vitest";

// The schemas live in the sibling `spec/` component, not in this package.
const SCHEMAS = join(import.meta.dirname, "..", "..", "..", "spec", "schemas");
const FIXTURE = join(import.meta.dirname, "..", "fixtures", "file-spec");

function ajv(): Ajv2020 {
  // The schemas declare `format` keywords ajv carries no validator for;
  // the shapes, not the string formats, are what is asserted.
  const compiler = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
  // The MCP Registry's `server.json` schema is draft-07 (`kinds/vendor/mcp/README.md`).
  compiler.addMetaSchema(draft07);
  const parse = (path: string): SchemaObject =>
    JSON.parse(readFileSync(join(SCHEMAS, path), "utf8")) as SchemaObject;
  const load = (path: string): void => {
    compiler.addSchema(parse(path));
  };
  // Each file carries its own relative `$id`, which is what the cross-refs use.
  for (const name of readdirSync(SCHEMAS).filter((n) => n.endsWith(".schema.json"))) load(name);
  const kinds = readdirSync(join(SCHEMAS, "kinds"), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".json"))
    .map((name) => posix.join("kinds", ...name.split(sep)));
  for (const path of kinds) {
    // Another project's schema keeps that project's `$id`, so it is reached by its path here.
    if (path.includes("/vendor/")) compiler.addSchema(parse(path), path);
    else load(path);
  }
  return compiler;
}

function check(compiler: Ajv2020, schema: string, document: unknown): string[] {
  const validate = compiler.getSchema(schema);
  if (validate === undefined) throw new Error(`${schema} did not compile`);
  if (validate(document)) return [];
  return (validate.errors ?? []).map((error) => `${error.instancePath || "/"} ${error.message}`);
}

const read = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURE, name), "utf8"));

const MCP_SERVER = "acme-registry/artifacts/engineering/mcp_server/issue-tracker/1.2.0";

// Read in place from the spec, so they stay honest about the registries this client reads.
describe("the file spec schemas", () => {
  const compiler = ajv();
  const examples = join(import.meta.dirname, "../../../examples");
  const envelope = (path: string): unknown =>
    JSON.parse(readFileSync(join(examples, path, "artifact.json"), "utf8"));

  test("accept a registry laid out by the current file spec", () => {
    expect(check(compiler, "registry.schema.json", read("registry.json"))).toEqual([]);
    expect(check(compiler, "index.schema.json", read("index.json"))).toEqual([]);
    expect(check(compiler, "versions.schema.json", read("versions.json"))).toEqual([]);
    expect(check(compiler, "artifact.schema.json", read("artifact.json"))).toEqual([]);
  });

  test("accept the example server, its server.json checked by the MCP Registry schema", () => {
    const server = JSON.parse(readFileSync(join(examples, MCP_SERVER, "server.json"), "utf8"));
    expect(check(compiler, "artifact-known-kinds.schema.json", envelope(MCP_SERVER))).toEqual([]);
    expect(check(compiler, "kinds/mcp_server.json#/$defs/document", server)).toEqual([]);
  });

  test("accept the cross-registry fork and the same-registry copy", () => {
    for (const path of [
      "fork-registry/artifacts/platform/skill/pr-review/1.0.0",
      "fork-registry/artifacts/platform/skill/pr-review-security/1.0.0",
    ]) {
      expect(check(compiler, "artifact.schema.json", envelope(path)), path).toEqual([]);
      expect(check(compiler, "artifact-known-kinds.schema.json", envelope(path)), path).toEqual([]);
    }
  });
});
