import { describe, expect, test } from "vitest";
import { mergedVersions, type OfferedVersion } from "./merge.ts";

const OFFER: OfferedVersion = {
  namespace: "mine",
  kind: "skill",
  name: "my-helper",
  version: "0.2.0",
  digest: "sha256:bbbb",
  description: "mine",
};

describe("mergedVersions", () => {
  test("never makes a prerelease latest while a release is active", () => {
    const row = (version: string) => ({
      version,
      digest: `sha256:${version}`,
      published_at: "2026-01-01T00:00:00Z",
      status: "active",
      yanked: false,
    });
    const existing = {
      namespace: "mine",
      kind: "skill",
      name: "my-helper",
      latest: "0.2.0",
      versions: [row("0.1.0"), row("0.2.0")],
    };
    const candidate = { ...OFFER, version: "1.0.0-rc.1" };
    expect(mergedVersions(existing, candidate, "2026-01-02T00:00:00Z").latest).toBe("0.2.0");
    const only = { ...existing, latest: undefined, versions: [] };
    expect(mergedVersions(only, candidate, "2026-01-02T00:00:00Z").latest).toBe("1.0.0-rc.1");
  });
});
