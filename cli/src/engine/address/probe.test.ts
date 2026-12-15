import { describe, expect, vi } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { insideRegistry } from "./probe.ts";

// Settling a pasted link asks the host which refs exist; these links name `main` plainly.
vi.mock("#adapters/git/api.ts", async (original) => ({
  ...(await original<typeof import("#adapters/git/api.ts")>()),
  settlePastedLink: async <T>(pasted: T) => pasted,
}));

describe("insideRegistry", () => {
  test("splits a pasted link into the registry's folder and the artifact", async () => {
    const link =
      "https://github.com/acme/tools/tree/main/registry/artifacts/engineering/skill/pr-review/1.2.0";
    expect(await insideRegistry(link, "/")).toEqual({
      registry: "github.com/acme/tools",
      flags: { ref: "main", path: "registry" },
      address: "engineering/skill/pr-review@1.2.0",
    });
    expect(
      await insideRegistry(
        "https://github.com/acme/tools/tree/main/artifacts/ops/agent/triage",
        "/",
      ),
    ).toEqual({
      registry: "github.com/acme/tools",
      flags: { ref: "main" },
      address: "ops/agent/triage",
    });
  });
});
