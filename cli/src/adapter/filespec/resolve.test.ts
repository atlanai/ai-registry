import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { skillBody, writeSpecRoot } from "#test/kit/spec-root.ts";
import { resolveFromRoot } from "./resolve.ts";

describe("a registry document built to attack the terminal", () => {
  const TITLE = "\u001B]0;title\u0007";

  test("is named in an error with its escapes shown, not acted on", async ({ tmp }) => {
    const at = join(tmp, "registry");
    await writeSpecRoot(at, [
      {
        namespace: "aireg",
        kind: "skill",
        name: "add",
        versions: [{ version: "0.1.0", files: { "SKILL.md": skillBody("add") } }],
      },
    ]);
    const hostile = async (path: string) => {
      const bytes = await readFile(join(at, path)).catch(() => undefined);
      if (path !== "index.json" || bytes === undefined) return bytes;
      const index = JSON.parse(new TextDecoder().decode(bytes));
      index.entries[0].name = `zz${TITLE}`;
      return new TextEncoder().encode(JSON.stringify(index));
    };
    const failed = resolveFromRoot(hostile, { blobUrl: "blobs", wanted: [], all: true });
    await expect(failed).rejects.toThrow(/lists "aireg\/skill\/zz\\u001b\]0;title\\u0007@0\.1\.0"/);
  });

  test("that is not JSON is refused without quoting its bytes", async () => {
    const read = async (path: string) =>
      path === "index.json" ? new TextEncoder().encode(`{"kind": x${TITLE}`) : undefined;
    const failed = resolveFromRoot(read, { blobUrl: "blobs", wanted: [], all: true });
    await expect(failed).rejects.toThrow(/^index\.json is not valid JSON\.$/);
  });
});
