import { describe, expect, test } from "vitest";
import { encodeKeyring, releaseKey } from "#test/kit/release.ts";
import { decodeTrustedKeys } from "./keyring.ts";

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
