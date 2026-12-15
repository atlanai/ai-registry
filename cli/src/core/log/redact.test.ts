import { describe, expect, test } from "vitest";
import { KEYED_MARKER, maskUserinfo, redactKeyedText, redactKeyedValue } from "./redact.ts";

/** Shaped like a GitHub token, built here so the source holds no token-shaped literal. */
const TOKEN = `ghp_${"0".repeat(36)}`;
/** Synthetic and credential-shaped only in length, so no scanner reads it as a provider's. */
const OPAQUE = `synthetic-credential-${"0".repeat(8)}`;

describe("keyed fields", () => {
  test("masks KEY=value lines and password flags in free text, leaving other pairs alone", () => {
    const text = 'export DB_PASSWORD="hunter22" PORT=5432 token: abcdefgh --password s3cret -p 9';
    const out = redactKeyedText(text);
    expect(out.text).toContain(`DB_PASSWORD="${KEYED_MARKER}"`);
    expect(out.text).toContain("PORT=5432");
    expect(out.text).toContain(`token: ${KEYED_MARKER}`);
    expect(out.text).toContain(`--password ${KEYED_MARKER}`);
    expect(out.text).toContain("-p 9");
    expect(out.count).toBe(3);
  });
});

describe("authorization in free text", () => {
  test("keeps the scheme of an Authorization header and hides the rest of its value", () => {
    for (const scheme of ["Bearer", "Basic", "token", "Digest"]) {
      const out = redactKeyedText(`> Authorization: ${scheme} ${OPAQUE}`);
      expect(out.text, scheme).toBe(`> Authorization: ${scheme} ${KEYED_MARKER}`);
      expect(out.count, scheme).toBe(1);
    }
  });
});

describe("url userinfo", () => {
  test("masks the whole userinfo a clone error quotes back, keeping the host readable", () => {
    const out = maskUserinfo(`fatal: unable to access 'https://x:${TOKEN}@github.com/a/b'`);
    expect(out).toContain(`https://${KEYED_MARKER}@github.com/a/b`);
    expect(out).not.toContain(TOKEN);
  });
});

describe("redactKeyedValue", () => {
  test("masks a secret key's whole subtree and scans every other string", () => {
    const out = redactKeyedValue({
      apiKey: "anything",
      nested: { password: { a: 1 } },
      max_tokens: 4096,
      note: "export DB_PASSWORD=hunter22",
    }) as Record<string, unknown>;
    expect(out.apiKey).toBe(KEYED_MARKER);
    expect((out.nested as Record<string, unknown>).password).toBe(KEYED_MARKER);
    expect(out.max_tokens).toBe(4096);
    expect(out.note).toBe(`export DB_PASSWORD=${KEYED_MARKER}`);
  });
});

describe("masking long input", () => {
  test("takes linear time on text built to make a backtracking pattern stall", () => {
    const hostile = `${"a".repeat(200_000)}://${"b".repeat(200_000)}`;
    const started = Date.now();
    expect(maskUserinfo(hostile)).toBe(hostile);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
