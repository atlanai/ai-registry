import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { type SpecArtifact, skillBody, writeSpecRoot } from "#test/kit/spec-root.ts";
import { resolveFromRoot } from "./resolve.ts";

let scratch: string;
test.beforeEach(({ tmp }) => {
  scratch = tmp;
});

const OPS_ADD: SpecArtifact = {
  namespace: "ops",
  kind: "skill",
  name: "add",
  versions: [
    { version: "1.0.0", files: { "SKILL.md": skillBody("add") } },
    {
      version: "1.1.0",
      yanked: true,
      reason: "broke the build",
      files: { "SKILL.md": skillBody("add", "add", "1.1.0") },
    },
  ],
};

const OPS_GATE: SpecArtifact = {
  namespace: "ops",
  kind: "skill",
  name: "gate",
  latest: "1.1.0",
  versions: [
    { version: "1.0.0", status: "deprecated", files: { "SKILL.md": skillBody("gate") } },
    {
      version: "1.1.0",
      status: "blocked",
      reason: "leaks tokens",
      files: { "SKILL.md": skillBody("gate", "gate", "1.1.0") },
    },
  ],
};

const OPS_DRAFT: SpecArtifact = {
  namespace: "ops",
  kind: "skill",
  name: "draft",
  versions: [{ version: "0.1.0", status: "draft", files: { "SKILL.md": skillBody("draft") } }],
};

async function root(
  extra: readonly SpecArtifact[] = [],
): Promise<(path: string) => Promise<Uint8Array | undefined>> {
  const at = join(scratch, "registry");
  await writeSpecRoot(at, [
    {
      namespace: "aireg",
      kind: "skill",
      name: "add",
      versions: [{ version: "0.1.0", files: { "SKILL.md": skillBody("add") } }],
    },
    {
      namespace: "aireg",
      kind: "skill",
      name: "use",
      versions: [{ version: "0.1.0", status: "archived", files: { "SKILL.md": skillBody("use") } }],
    },
    ...extra,
  ]);
  return (path) => readFile(join(at, path)).catch(() => undefined);
}

type Wanted = Parameters<typeof resolveFromRoot>[1]["wanted"];

test.each<[string, Wanted, string[], string[]]>([
  ["a blocked latest a request does not pin", [{ name: "gate" }], [], ["1.1.0 blocked"]],
  [
    "a blocked version even when pinned",
    [{ name: "gate", namespace: "ops", version: "1.1.0" }],
    [],
    ["1.1.0 blocked"],
  ],
  ["a draft no pin names", [{ name: "draft" }], [], ["0.1.0 draft"]],
  ["a draft a pin names", [{ name: "draft", version: "0.1.0" }], ["ops/skill/draft/0.1.0"], []],
  [
    "a yanked version a pin names",
    [{ name: "add", namespace: "ops", version: "1.1.0" }],
    ["ops/skill/add/1.1.0"],
    [],
  ],
  ["a deprecated version", [{ name: "gate", version: "1.0.0" }], ["ops/skill/gate/1.0.0"], []],
])("installs or withholds %s by its status", async (_, wanted, installed, withheld) => {
  const read = await root([OPS_ADD, OPS_GATE, OPS_DRAFT]);
  const resolved = await resolveFromRoot(read, { blobUrl: "blobs", wanted });
  expect(resolved.artifacts.map((item) => item.id.replace("artifacts/", ""))).toEqual(installed);
  expect((resolved.withheld ?? []).map((item) => `${item.version} ${item.status}`)).toEqual(
    withheld,
  );
});

test("leaves an archived artifact out of a whole namespace, yet installs it by name", async () => {
  const read = await root();
  const all = await resolveFromRoot(read, { blobUrl: "blobs", wanted: [], all: true });
  expect(all.artifacts.map((item) => item.envelope.metadata.name)).toEqual(["add"]);
  const named = await resolveFromRoot(read, { blobUrl: "blobs", wanted: [{ name: "use" }] });
  expect(named.artifacts.map((item) => item.envelope.metadata.name)).toEqual(["use"]);
});
