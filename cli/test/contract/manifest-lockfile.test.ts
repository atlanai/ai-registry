import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020, type SchemaObject } from "ajv/dist/2020.js";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { formatLock, parseLock } from "#core/lock.ts";
import { EXPORT_KEYS, MANIFEST_KEYS, REGISTRY_KEYS } from "#core/manifest/model.ts";
import { parseManifest } from "#core/manifest/parse.ts";
import { GENERATED, render, specCopies } from "#scripts/schema/generate.ts";

const SCHEMAS = join(import.meta.dirname, "..", "..", "schema");
const FIXTURES = join(import.meta.dirname, "..", "fixtures");

function validator(name: string) {
  const schema = JSON.parse(readFileSync(join(SCHEMAS, name), "utf8")) as SchemaObject;
  return new Ajv2020({ allErrors: true, strict: true }).compile(schema);
}

function fixtures(kind: string): { name: string; text: string }[] {
  const dir = join(FIXTURES, kind);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".yml"))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
}

function accepts(read: (text: string) => unknown, text: string): boolean {
  try {
    read(text);
    return true;
  } catch {
    return false;
  }
}

// Schema and parser must agree, or one of them is lying to whoever edits the
// file. `invalid-semantic-` marks what a schema cannot reach.
test("manifest.schema.json and the parser agree on every fixture", () => {
  const validate = validator("manifest.schema.json");
  for (const { name, text } of fixtures("manifest")) {
    const shaped = validate(parse(text) ?? {});
    const why = `${name}: ${JSON.stringify(validate.errors)}`;
    const parsed = accepts((input) => parseManifest(input), text);
    const valid = name.startsWith("valid-");
    expect(shaped, why).toBe(valid || name.startsWith("invalid-semantic-"));
    expect(parsed, name).toBe(valid);
  }
});

// Reading is deliberately looser, so the parser is not held to this answer; what the
// writer produces is the contract the schema describes.
test("lockfile.schema.json judges every fixture, and accepts what the writer produces", () => {
  const validate = validator("lockfile.schema.json");
  for (const { name, text } of fixtures("lockfile")) {
    const valid = name.startsWith("valid-");
    expect(validate(parse(text) ?? {}), `${name}: ${JSON.stringify(validate.errors)}`).toBe(valid);
    if (!valid) continue;
    const written = parse(formatLock(parseLock(text)));
    expect(validate(written), `${name}: ${JSON.stringify(validate.errors)}`).toBe(true);
  }
});

// Catches a key added to the parser that no fixture would mention.
test("the manifest schema describes every key the parser reads", () => {
  interface Node {
    properties?: Record<string, unknown>;
    patternProperties?: Record<string, Node>;
    anyOf?: Node[];
    items?: Node;
  }
  const schema = JSON.parse(
    readFileSync(join(SCHEMAS, "manifest.schema.json"), "utf8"),
  ) as Required<Pick<Node, "properties">> & Node;
  const props = (node: Node | undefined): string[] => Object.keys(node?.properties ?? {});
  // A `Record<string, T>` becomes one pattern property; this reaches `T`.
  const entry = (node: unknown): Node =>
    Object.values((node as Node).patternProperties ?? {})[0] ?? {};

  expect(Object.keys(schema.properties).sort()).toEqual([...MANIFEST_KEYS].sort());
  const registry = (entry(schema.properties.registries).anyOf ?? []).flatMap(props);
  expect([...new Set(registry)].sort()).toEqual([...REGISTRY_KEYS].sort());
  const exports = schema.properties.exports as Node;
  expect((exports.items?.anyOf ?? []).flatMap(props).sort()).toEqual([...EXPORT_KEYS].sort());
});

// The regenerate-and-diff gate, where it can name the command to run.
test("the published schemas are what the definitions and the spec produce", () => {
  const expected = {
    ...Object.fromEntries(Object.entries(GENERATED).map(([name, def]) => [name, render(def)])),
    ...specCopies(),
  };
  for (const [name, text] of Object.entries(expected)) {
    const onDisk = readFileSync(join(SCHEMAS, name), "utf8");
    expect(onDisk, `${name}: run \`pnpm run schema\` and commit the result`).toBe(text);
  }
});
