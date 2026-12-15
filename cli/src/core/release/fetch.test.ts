import { describe, expect, test, vi } from "vitest";
import { ErrorCode } from "#core/errors.ts";
import { sha256Hex } from "#core/fs/hash.ts";
import { downloadArtifact, fetchOriginBytes } from "./fetch.ts";

const url = "https://releases.example.test/manifest.json";
function streaming(headers?: Record<string, string>) {
  let pulls = 0;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;
        if (pulls > 10) controller.close();
        else controller.enqueue(new Uint8Array([1, 2]));
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  const response = new Response(body, headers === undefined ? {} : { headers });
  return { response, cancel, pulls: () => pulls };
}

describe("bounded release downloads", () => {
  test.each(["1"])("cancels an oversized body with content length %s", async (declared) => {
    const stream = streaming(declared === undefined ? undefined : { "content-length": declared });
    await expect(
      fetchOriginBytes(url, 3, async () => stream.response, undefined),
    ).rejects.toMatchObject({ code: ErrorCode.Integrity });
    expect(stream.pulls()).toBe(2);
    expect(stream.cancel).toHaveBeenCalledTimes(1);
    expect(stream.response.body?.locked).toBe(false);
  });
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
