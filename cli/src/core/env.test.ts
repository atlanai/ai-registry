import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { envName, registryToken, SETTINGS, type Setting, withRegistryTokens } from "./env.ts";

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
});

describe("withRegistryTokens", () => {
  test("puts a run's own tokens in place of the environment's, for that run alone", async () => {
    const env = { AIREG_TOKEN_ACME: "from-env" };
    const inside = await withRegistryTokens({ AIREG_TOKEN_KIT: "supplied" }, async () => {
      await Promise.resolve();
      return [registryToken("kit", env), registryToken("acme", env)];
    });
    expect(inside).toEqual(["supplied", undefined]);
    expect([registryToken("kit", env), registryToken("acme", env)]).toEqual([
      undefined,
      "from-env",
    ]);
  });
});
