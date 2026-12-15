import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { type PublishInput, type ReadPath, readVersions, rootReader } from "#adapter/index.ts";
import { test } from "#test/kit/fixtures.ts";
import { writeOffer } from "./publish.ts";

/** No other process writes these folders, so the lease is the run itself. */
const alone = <T>(_key: string, run: () => Promise<T>) => run();

const body = (text: string) => new TextEncoder().encode(text);

function offer(overrides: Partial<PublishInput> = {}): PublishInput {
  return {
    name: "lint",
    kind: "skill",
    namespace: "house",
    version: "1.0.0",
    description: "Lint it.",
    contentId: "sha256:unused-here",
    files: [{ path: "SKILL.md", content: body("---\nname: lint\n---\nOne.\n"), executable: false }],
    ...overrides,
  };
}

let root: string;
test.beforeEach(async ({ tmp }) => {
  root = tmp;
});
/** The same reader the adapters use, so what was written is what gets read. */
function read(dir: string): ReadPath {
  return rootReader(dir);
}

test("never rewrites a released version, nor writes another in its place", async () => {
  const first = offer({
    files: [
      { path: "SKILL.md", content: body("One.\n"), executable: false },
      { path: "extra.md", content: body("kept\n"), executable: false },
    ],
  });
  await writeOffer(root, [first], "2026-01-02T00:00:00Z", alone);
  const fresh = offer({ name: "fresh" });

  await expect(
    writeOffer(root, [fresh, offer()], "2026-01-03T00:00:00Z", alone),
  ).rejects.toMatchObject({
    failure: "conflict",
    message: "house/skill/lint@1.0.0 is already published with other content.",
  });

  const versions = await readVersions(read(root), "house", "skill", "lint");
  expect(versions.versions.map((each) => each.version)).toEqual(["1.0.0"]);
  expect(await readFile(join(root, "artifacts/house/skill/lint/1.0.0/extra.md"), "utf8")).toBe(
    "kept\n",
  );
  // Refused before anything was written, so the change beside it is not there either.
  await expect(readFile(join(root, "artifacts/house/skill/fresh/versions.json"))).rejects.toThrow();
  expect((await writeOffer(root, [first], "2026-01-04T00:00:00Z", alone)).unchanged).toBe(true);
});
