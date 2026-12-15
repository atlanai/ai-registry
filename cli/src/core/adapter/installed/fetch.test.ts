import { describe, expect, test } from "vitest";
import { ErrorCode } from "#core/errors.ts";
import { sha256Hex } from "#core/fs/hash.ts";
import { RELEASE_ADAPTER_FILE } from "#core/product.ts";
import { canonicalPayload, type ReleaseManifest } from "#core/release/manifest.ts";
import { manifestDocument, RELEASE_ORIGIN, releaseSigner } from "#test/kit/release.ts";
import { downloadAdapter, resolveAdapter } from "./fetch.ts";

const ORIGIN = RELEASE_ORIGIN;
const CHANNEL = `${ORIGIN}/adapters/acme/channels/stable/manifest.json`;
const VERSION_MANIFEST = `${ORIGIN}/adapters/acme/artifacts/v1.4.0/manifest.json`;
const ARTIFACT = `${ORIGIN}/adapters/acme/artifacts/v1.4.0/${RELEASE_ADAPTER_FILE}`;
const EVIL = "https://evil.example/pwn";
const payload = new TextEncoder().encode("export default { id: 'acme' };\n");

function manifestOf(over: Partial<ReleaseManifest> = {}): ReleaseManifest {
  return {
    adapter: "acme",
    channel: "stable",
    version: "1.4.0",
    minimumVersion: undefined,
    publishedAt: "2026-09-19T09:00:00.000Z",
    artifacts: [
      { name: RELEASE_ADAPTER_FILE, sha256: sha256Hex(payload), size: payload.byteLength },
    ],
    ...over,
  };
}

function document(manifest: ReleaseManifest, signature: string, url = ARTIFACT): string {
  return JSON.stringify(manifestDocument(manifest, signature, url));
}

function origin(bodies: Record<string, string>, bytes: Uint8Array, seen: string[]): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    seen.push(url);
    if (init?.redirect !== "error") throw new Error(`${url} was fetched following redirects`);
    if (url in bodies) return new Response(bodies[url], { status: 200 });
    if (url === ARTIFACT) return new Response(bytes, { status: 200 });
    return new Response("not found", { status: 404 });
  };
}

describe("resolveAdapter", () => {
  test("pins through the version directory, and never fetches the manifest url field", async () => {
    const keys = releaseSigner();
    const manifest = manifestOf();
    const seen: string[] = [];
    const $fetch = origin(
      { [VERSION_MANIFEST]: document(manifest, keys.sign(canonicalPayload(manifest)), EVIL) },
      payload,
      seen,
    );

    const release = await resolveAdapter({ id: "acme", version: "1.4.0" }, keys.stamp, $fetch);
    expect(release.plan.url).toBe(ARTIFACT);
    expect(seen).toEqual([VERSION_MANIFEST]);
    expect(await downloadAdapter(release, $fetch)).toEqual(payload);
    expect(seen).not.toContain(EVIL);
    expect(seen).not.toContain(CHANNEL);
  });

  test("refuses another adapter's signed release before downloading it", async () => {
    const keys = releaseSigner();
    const manifest = manifestOf({ adapter: "other" });
    const seen: string[] = [];
    const $fetch = origin(
      { [CHANNEL]: document(manifest, keys.sign(canonicalPayload(manifest))) },
      payload,
      seen,
    );
    await expect(
      resolveAdapter({ id: "acme", version: undefined }, keys.stamp, $fetch),
    ).rejects.toMatchObject({
      code: ErrorCode.Integrity,
      message: "The release server offered adapter other, not acme.",
    });
    expect(seen).toEqual([CHANNEL]);
  });
});
