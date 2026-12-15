import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { sourceContext } from "#test/kit/source-context.ts";
import { assertAdapterCompliance } from "./compliance.ts";
import { ADAPTER_PROTOCOL, type SourceAdapter, type SourceContext } from "./contract.ts";
import { defineAdapter } from "./define.ts";
import { ENVELOPE_API_VERSION } from "./spec/types.ts";

const BODY = new TextEncoder().encode("# lint\n");
const DIGEST = `sha256:${createHash("sha256").update(BODY).digest("hex")}`;

function context(): SourceContext {
  return sourceContext({ registry: "probe", location: "probe://x", config: {}, key: "sha256:k" });
}

function serving(): SourceAdapter {
  return defineAdapter({
    id: "probe",
    displayName: "Probe",
    artifactKinds: ["skill"],
    dispatch: { schemes: ["probe"] },
    connect: async () => ({
      resolve: async () => ({
        artifacts: [
          {
            id: "skills/lint",
            kind: "skill",
            envelope: {
              apiVersion: ENVELOPE_API_VERSION,
              kind: "skill",
              metadata: { name: "lint" },
              files: [{ path: "SKILL.md", digest: DIGEST, size: BODY.byteLength }],
            },
            files: [{ path: "SKILL.md", locator: "SKILL.md", executable: false }],
          },
        ],
      }),
      fetch: async () => BODY,
      close: async () => {},
    }),
  });
}

function tampered(): SourceAdapter {
  const adapter = serving();
  const original = adapter.connect;
  adapter.connect = async (ctx) => {
    const handle = await original.call(adapter, ctx);
    return { ...handle, fetch: async () => new Uint8Array([1]) };
  };
  return adapter;
}

describe("assertAdapterCompliance", () => {
  test("accepts a well-formed adapter", async () => {
    await expect(assertAdapterCompliance(serving(), context())).resolves.toBeUndefined();
  });

  test.each<[string, () => SourceAdapter, RegExp]>([
    ["bytes that do not match their digest", tampered, /digest/],
    [
      "a sign-in the capabilities do not declare",
      () => ({
        ...serving(),
        auth: { login: async () => ({ credential: { type: "bearer", accessToken: "synthetic" } }) },
      }),
      /did not declare auth/,
    ],
    [
      "a publish flag without a method",
      () => ({ ...serving(), capabilities: { ...serving().capabilities, publish: true } }),
      /no publish/,
    ],
    [
      "a foreign protocol",
      () => ({ ...serving(), protocol: (ADAPTER_PROTOCOL + 1) as typeof ADAPTER_PROTOCOL }),
      /protocol/,
    ],
    ["an id a manifest could not name", () => ({ ...serving(), id: "Probe.v2" }), /is not/],
  ])("refuses %s", async (_, adapter, message) => {
    await expect(assertAdapterCompliance(adapter(), context())).rejects.toThrow(message);
  });
});
