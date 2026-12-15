import { describe, expect, test } from "vitest";
import { AdapterError, type Envelope, type SourceAdapter } from "#adapter/index.ts";
import { ENVELOPE_API_VERSION } from "#adapter/spec/types.ts";
import { resolveArtifacts } from "./connect.ts";

/** Composed by hand, not built: these listings are meant to be malformed. */
function serving(files: { path: string; locator?: string }[]): SourceAdapter {
  const envelope: Envelope = {
    apiVersion: ENVELOPE_API_VERSION,
    kind: "skill",
    metadata: { name: "lint" },
    files: files.map((file) => ({ path: file.path, digest: `sha256:${"0".repeat(64)}`, size: 0 })),
  };
  return {
    id: "probe",
    displayName: "Probe",
    protocol: 1,
    artifactKinds: ["skill"],
    dispatch: { schemes: ["probe"] },
    capabilities: { pinsSource: false, publish: false, auth: false },
    connect: async () => ({
      resolve: async () => ({
        artifacts: [
          {
            id: "a1",
            kind: "skill" as const,
            envelope,
            files: files.map((file) => ({
              path: file.path,
              locator: file.locator ?? file.path,
              executable: false,
            })),
          },
        ],
      }),
      fetch: async () => new Uint8Array(),
      close: async () => {},
    }),
  };
}

async function resolveWith(adapter: SourceAdapter) {
  const open = {
    adapter,
    handle: await adapter.connect({
      source: { registry: "probe", location: "probe://x", config: {}, key: "sha256:k" },
      credential: undefined,
      signal: new AbortController().signal,
      limits: { timeoutMs: 1000, retries: 0 },
      onBytes: () => {},
      cacheDir: () => "",
      exclusive: (_key, run) => run(),
    }),
    key: "sha256:k",
  };
  return resolveArtifacts(open, []);
}

describe("what the client refuses from an adapter", () => {
  test.each([["../escape.md"], ["/etc/passwd"], [".git/config"]])(
    "rejects the published path %j",
    async (path) => {
      await expect(resolveWith(serving([{ path }]))).rejects.toThrow(AdapterError);
    },
  );

  test("rejects two paths a case-insensitive disk stores as one", async () => {
    await expect(
      resolveWith(serving([{ path: "SKILL.md" }, { path: "skill.md" }])),
    ).rejects.toThrow('describes "skill.md" and "SKILL.md", which are one file on most disks');
  });
});
