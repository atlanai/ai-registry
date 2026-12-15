import { beforeEach, describe, expect, test, vi } from "vitest";
import { sha256Hex } from "#core/fs/hash.ts";
import { releaseBinary } from "#core/product.ts";
import { canonicalPayload, type ReleaseManifest } from "#core/release/manifest.ts";
import { releasePlatform } from "#core/release/platform.ts";
import type { ReleaseStamp } from "#core/release/stamp.ts";
import { manifestDocument, RELEASE_ORIGIN, releaseSigner } from "#test/kit/release.ts";
import { downloadRelease, resolveRelease } from "./release.ts";

// The stamp is build-time only by design, so a test mocks it instead of an env override.
const stub = vi.hoisted(() => ({ stamp: undefined as ReleaseStamp | undefined }));

vi.mock("#core/release/stamp.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#core/release/stamp.ts")>();
  return {
    ...actual,
    releaseStamp: (env?: NodeJS.ProcessEnv) => stub.stamp ?? actual.releaseStamp(env),
  };
});

const ORIGIN = RELEASE_ORIGIN;
const MANIFEST = `${ORIGIN}/channels/stable/manifest.json`;
/** This host's own artifact, so the derived URL is the one the client builds. */
const PLATFORM = releasePlatform();
if (PLATFORM === undefined) throw new Error(`no release platform for ${process.platform}`);
const BINARY = releaseBinary(PLATFORM);
const ARTIFACT = `${ORIGIN}/artifacts/v0.2.0/${BINARY}`;

const payload = new TextEncoder().encode("a standalone executable");

function manifestOf(over: Partial<ReleaseManifest> = {}): ReleaseManifest {
  return {
    channel: "stable",
    version: "0.2.0",
    minimumVersion: "0.1.0",
    publishedAt: "2026-09-17T09:00:00.000Z",
    artifacts: [{ name: BINARY, sha256: sha256Hex(payload), size: payload.byteLength }],
    ...over,
  };
}

/** The wire document, with the unsigned `url` a publisher may add for humans. */
function document(
  manifest: ReleaseManifest,
  signature: string,
  url = ARTIFACT,
  keyId = "release",
): string {
  return JSON.stringify(manifestDocument(manifest, signature, url, keyId));
}

function origin(body: string, bytes: Uint8Array, seen: string[]): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    seen.push(url);
    if (init?.redirect !== "error") throw new Error(`${url} was fetched following redirects`);
    if (url === MANIFEST) return new Response(body, { status: 200 });
    if (url === ARTIFACT) return new Response(bytes, { status: 200 });
    return new Response("not found", { status: 404 });
  };
}

beforeEach(() => {
  stub.stamp = undefined;
});

describe("resolveRelease from the signed channel", () => {
  test("reads the stable manifest and derives the artifact URL", async () => {
    const keys = releaseSigner();
    stub.stamp = keys.stamp;
    const manifest = manifestOf();
    const seen: string[] = [];
    const $fetch = origin(document(manifest, keys.sign(canonicalPayload(manifest))), payload, seen);

    const release = await resolveRelease({}, $fetch);
    expect(release.version).toBe("0.2.0");
    expect(release.plan).toEqual({
      kind: "manifest",
      url: ARTIFACT,
      name: BINARY,
      sha256: sha256Hex(payload),
      size: payload.byteLength,
    });
    expect(seen).toEqual([MANIFEST]);
    expect(release.minimumVersion).toBe("0.1.0");
    expect(await downloadRelease(release, $fetch)).toEqual(payload);
    expect(seen).toEqual([MANIFEST, ARTIFACT]);
  });

  test("refuses a manifest this build has no key for", async () => {
    const keys = releaseSigner();
    stub.stamp = keys.stamp;
    const signature = keys.sign(canonicalPayload(manifestOf()));
    const body = document(manifestOf(), signature, ARTIFACT, "rotated-out");
    await expect(resolveRelease({}, origin(body, payload, []))).rejects.toThrow(
      /not signed by a trusted key/,
    );
  });
});
