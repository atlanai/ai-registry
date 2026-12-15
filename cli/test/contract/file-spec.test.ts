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

const MCP_SERVER = join(
  import.meta.dirname,
  "../../../examples/acme-registry/artifacts/engineering/mcp_server/issue-tracker/1.2.0",
);

// Read in place from the spec, so they stay honest about the registries this client reads.
describe("the file spec schemas", () => {
  const compiler = ajv();

  test("accept a registry laid out by the current file spec", () => {
    expect(check(compiler, "registry.schema.json", read("registry.json"))).toEqual([]);
    expect(check(compiler, "index.schema.json", read("index.json"))).toEqual([]);
    expect(check(compiler, "versions.schema.json", read("versions.json"))).toEqual([]);
    expect(check(compiler, "artifact.schema.json", read("artifact.json"))).toEqual([]);
  });

  test("accept the example MCP server, its server.json held to the versions the spec vendors", () => {
    const DOCUMENT = "kinds/mcp_server.json#/$defs/document";
    const example = (file: string): Record<string, unknown> =>
      JSON.parse(readFileSync(join(MCP_SERVER, file), "utf8")) as Record<string, unknown>;
    const server = example("server.json");
    expect(check(compiler, "artifact-known-kinds.schema.json", example("artifact.json"))).toEqual(
      [],
    );
    expect(check(compiler, DOCUMENT, server)).toEqual([]);
    expect(check(compiler, DOCUMENT, { ...server, name: "issue-tracker" })).toContain(
      '/name must match pattern "^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$"',
    );
    const future = "https://static.modelcontextprotocol.io/schemas/2099-01-01/server.schema.json";
    expect(check(compiler, DOCUMENT, { ...server, $schema: future })).toContain(
      "/$schema must be equal to one of the allowed values",
    );
    // The envelope holds only the slug and description, never a copy of server.json.
    const envelope = example("artifact.json") as { spec: Record<string, unknown> };
    envelope.spec.server = server;
    expect(check(compiler, "artifact-known-kinds.schema.json", envelope)).toContain(
      "/spec must NOT have additional properties",
    );
  });
});

describe("the derived_from relationship", () => {
  const compiler = ajv();
  const EXAMPLES = join(import.meta.dirname, "../../../examples");
  const envelope = (path: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(EXAMPLES, path, "artifact.json"), "utf8")) as Record<
      string,
      unknown
    >;
  const both = (document: unknown): string[] => [
    ...check(compiler, "artifact.schema.json", document),
    ...check(compiler, "artifact-known-kinds.schema.json", document),
  ];
  const edge = {
    rel_type: "derived_from",
    to: "engineering/skill/pr-review@1.2.0",
    registry_url: "https://registry.acme.example",
    digest: `sha256:${"a".repeat(64)}`,
  };
  const relationship = (document: unknown) => check(compiler, "relationship.schema.json", document);

  test("accepts a fork, a copy, and a release whose lineage is unknown", () => {
    expect(both(envelope("fork-registry/artifacts/platform/skill/pr-review/1.0.0"))).toEqual([]);
    const copy = envelope("fork-registry/artifacts/platform/skill/pr-review-security/1.0.0");
    expect(both(copy)).toEqual([]);
    const { relationships: _dropped, ...unknown } = copy;
    expect(both(unknown)).toEqual([]);
    expect(both(envelope("acme-registry/artifacts/engineering/skill/pr-review/1.2.0"))).toEqual([]);
  });

  test("pins another root only on derived_from, and only by its content digest", () => {
    const { digest: _digest, ...undigested } = edge;
    const { registry_url: _url, ...pinned } = edge;
    expect(relationship(edge)).toEqual([]);
    expect(relationship(pinned)).toEqual([]);
    expect(relationship(undigested)).toContain("/ must have required property 'digest'");
    expect(relationship({ ...edge, digest: "sha256:ABC" })).toContain(
      '/digest must match pattern "^sha256:[a-f0-9]{64}$"',
    );
    expect(relationship({ ...edge, registry_url: "https://registry.acme.example/" })).toContain(
      '/registry_url must match pattern "^https://[^\\s]*[^/\\s]$"',
    );
    expect(relationship({ ...pinned, rel_type: "depends_on" })).toContain(
      "/digest boolean schema is false",
    );
    expect(relationship({ ...edge, rel_type: "depends_on" })).toContain(
      "/rel_type must be equal to constant",
    );
  });
});
