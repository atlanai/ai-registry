import { describe, expect, test } from "vitest";
import { KEYED_MARKER, maskUserinfo, redactKeyedText } from "./redact.ts";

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
  test("hides a header value with no scheme, a proxy header, and a quoted header", () => {
    expect(redactKeyedText(`authorization=${OPAQUE}`).text).toBe(`authorization=${KEYED_MARKER}`);
    expect(redactKeyedText(`Proxy-Authorization: Basic ${OPAQUE}`).text).toBe(
      `Proxy-Authorization: Basic ${KEYED_MARKER}`,
    );
    expect(redactKeyedText(`curl -H "Authorization: Bearer ${OPAQUE}" https://x`).text).toBe(
      `curl -H "Authorization: Bearer ${KEYED_MARKER}" https://x`,
    );
    expect(redactKeyedText(`{"Authorization":"token ${OPAQUE}","b":1}`).text).toBe(
      `{"Authorization":"token ${KEYED_MARKER}","b":1}`,
    );
  });
});

describe("url userinfo", () => {
  test("masks the whole userinfo a clone error quotes back, keeping the host readable", () => {
    const out = maskUserinfo(`fatal: unable to access 'https://x:${TOKEN}@github.com/a/b'`);
    expect(out).toContain(`https://${KEYED_MARKER}@github.com/a/b`);
    expect(out).not.toContain(TOKEN);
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
