import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect } from "vitest";
import { validateRoot } from "#core/filespec/validate/validate.ts";
import { test } from "#test/kit/fixtures.ts";
import { indexRoot } from "./indexer.ts";

const ACME = join(dirname(fileURLToPath(import.meta.url)), "../../../../examples/acme-registry");

let root: string;

test.beforeEach(async ({ tmp }) => {
  root = tmp;
  await cp(ACME, root, { recursive: true });
});

describe("indexRoot", () => {
  const RUBRIC = {
    path: "assets/rubric.json",
    digest: "sha256:28eb2235f00fa89d30904eb6e4a3625dca764a66a67aa9d55c56218c5138fc0c",
    size: 116,
    media_type: "application/json",
  };

  async function nextVersion(files: unknown[]): Promise<string> {
    const version = join(root, "artifacts", "engineering", "skill", "pr-review", "1.3.0");
    await mkdir(version, { recursive: true });
    await writeFile(
      join(version, "SKILL.md"),
      "---\nname: pr-review\ndescription: Reviews pull requests.\n---\n\nReview it.\n",
    );
    await writeFile(join(version, "artifact.json"), JSON.stringify({ files }));
    return version;
  }

  test("refuses to keep a blob-backed file whose blob is not there", async () => {
    await nextVersion([{ ...RUBRIC, digest: `sha256:${"0".repeat(64)}` }]);

    await expect(indexRoot(root, "2026-10-08T00:00:00Z")).rejects.toThrow(
      `artifacts/engineering/skill/pr-review/1.3.0/artifact.json keeps assets/rubric.json in the blob store, but blobs/sha256/${"0".repeat(64)} is missing.`,
    );
  });

  test("recomputes the catalog digest a yank moves", async () => {
    const path = "artifacts/engineering/skill/pr-review/versions.json";
    const at = join(root, path);
    const versions = JSON.parse(await readFile(at, "utf8"));
    Object.assign(versions.versions[0], { yanked: true, reason: "Flags false positives." });
    await writeFile(at, JSON.stringify(versions));
    expect((await validateRoot(root)).problems).toEqual([
      expect.objectContaining({ path, fix: "aireg registry index" }),
    ]);

    await indexRoot(root, "2026-10-08T00:00:00Z");

    expect((await validateRoot(root)).problems).toEqual([]);
    const rows = JSON.parse(await readFile(at, "utf8")).versions;
    const index = JSON.parse(await readFile(join(root, "index.json"), "utf8"));
    expect(
      index.entries.find((entry: { name: string }) => entry.name === "pr-review"),
    ).toMatchObject({ latest: "1.2.0", catalog_digest: rows[0].catalog_digest });
  });
});
