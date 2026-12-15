import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { envName, gitTimeoutMs, SETTINGS, type Setting, tokenVariable } from "./env.ts";

const DOCS = readFileSync(
  new URL("../../../docs/reference/environment.md", import.meta.url),
  "utf8",
);

describe("settings", () => {
  test.each(Object.keys(SETTINGS).filter((name) => SETTINGS[name as Setting].public))(
    "documents %s",
    (name) => {
      expect(DOCS).toContain(`\`${envName(name as Setting)}\``);
    },
  );

  test("names one token variable per registry alias", () => {
    expect(tokenVariable("acme-prod")).toBe("AIREG_TOKEN_ACME_PROD");
    expect(DOCS).toContain("`AIREG_TOKEN_<NAME>`");
  });
});

describe("gitTimeoutMs", () => {
  test("refuses anything else rather than reading a prefix of it", () => {
    for (const value of ["30s", "1e6", "1.5", "-1", "0"]) {
      expect(() => gitTimeoutMs({ AIREG_GIT_TIMEOUT_MS: value }), value).toThrow(
        `AIREG_GIT_TIMEOUT_MS is ${JSON.stringify(value)}, not a whole number of milliseconds.`,
      );
    }
  });
});
