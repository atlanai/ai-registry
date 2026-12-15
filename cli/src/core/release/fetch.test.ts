import { describe, expect, test } from "vitest";
import { ErrorCode } from "#core/errors.ts";
import { sha256Hex } from "#core/fs/hash.ts";
import { downloadArtifact } from "./fetch.ts";

const url = "https://releases.example.test/manifest.json";

describe("bounded release downloads", () => {
  test("refuses a download of the wrong size or checksum", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const plan = {
      kind: "manifest" as const,
      url,
      name: "synthetic",
      size: 3,
      sha256: sha256Hex(bytes),
    };
    expect(await downloadArtifact(plan, async () => new Response(bytes))).toEqual(bytes);
    await expect(
      downloadArtifact(plan, async () => new Response(new Uint8Array([1]))),
    ).rejects.toMatchObject({
      code: ErrorCode.Integrity,
      message: expect.stringMatching(/wrong size/),
    });
    await expect(
      downloadArtifact({ ...plan, sha256: "0".repeat(64) }, async () => new Response(bytes)),
    ).rejects.toMatchObject({
      code: ErrorCode.Integrity,
      message: expect.stringMatching(/failed its checksum/),
    });
  });
});
