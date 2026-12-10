import { compiler, problemsOf } from "#core/filespec/schema.ts";
import artifact from "#schema/artifact.schema.json" with { type: "json" };
import common from "#schema/common.schema.json" with { type: "json" };
import descriptor from "#schema/file-descriptor.schema.json" with { type: "json" };
import index from "#schema/index.schema.json" with { type: "json" };
import registry from "#schema/registry.schema.json" with { type: "json" };
import relationship from "#schema/relationship.schema.json" with { type: "json" };
import versions from "#schema/versions.schema.json" with { type: "json" };

const DOCUMENTS = { registry, index, versions, artifact };

const spec = compiler();
spec.addSchema(common);
// RE2 refuses the path pattern's lookahead, and `unwritable` says the same rule in words.
const { pattern: _pattern, ...path } = descriptor.properties.path;
spec.addSchema({ ...descriptor, properties: { ...descriptor.properties, path } });
// Its `if`s would say "must be equal to constant"; `edgeProblems` says the same rules in words.
const { allOf: _allOf, ...edge } = relationship;
spec.addSchema(edge);
for (const schema of Object.values(DOCUMENTS)) spec.addSchema(schema);

/** Section 3: the schemas are normative for a document's shape. */
export function shapeProblems(document: keyof typeof DOCUMENTS, value: unknown): string[] {
  const validate = spec.getSchema(DOCUMENTS[document].$id);
  if (validate === undefined) throw new Error(`${DOCUMENTS[document].$id} did not compile`);
  return problemsOf(validate, value, "the document");
}
