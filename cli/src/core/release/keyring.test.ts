import { sign } from "node:crypto";
import { describe, expect, test } from "vitest";
import { encodeKeyring, releaseKey } from "#test/kit/release.ts";
import { decodeTrustedKeys, verifyEd25519 } from "./keyring.ts";

describe("decodeTrustedKeys", () => {
  test("fails closed on an unresolved, malformed or short keyring", () => {
    expect(decodeTrustedKeys("")).toBeUndefined();
    expect(decodeTrustedKeys("__RELEASE_KEYRING__")).toBeUndefined();
    expect(decodeTrustedKeys(encodeKeyring({}))).toBeUndefined();
    expect(
      decodeTrustedKeys(encodeKeyring({ ok: Buffer.alloc(31).toString("base64") })),
    ).toBeUndefined();
    expect(decodeTrustedKeys(encodeKeyring({ "bad id": releaseKey().encoded }))).toBeUndefined();
    expect(decodeTrustedKeys(Buffer.from("[]", "utf8").toString("base64"))).toBeUndefined();
  });
});

describe("verifyEd25519", () => {
  test("accepts its own signature and rejects one byte of drift", () => {
    const { privateKey, encoded } = releaseKey();
    const keys = decodeTrustedKeys(encodeKeyring({ release: encoded }));
    const key = keys?.get("release");
    if (key === undefined) throw new Error("keyring did not decode");
    const payload = new TextEncoder().encode("release-manifest");
    const signature = new Uint8Array(sign(null, payload, privateKey));

    expect(verifyEd25519(key, payload, signature)).toBe(true);
    expect(verifyEd25519(key, new TextEncoder().encode("release-manifesu"), signature)).toBe(false);
    expect(verifyEd25519(key, payload, signature.slice(0, 10))).toBe(false);
  });
});
