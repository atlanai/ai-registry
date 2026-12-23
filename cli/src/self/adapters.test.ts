import { describe, expect, test } from "vitest";
import type { UninstallContext, UninstallResult } from "#adapter/contract.ts";
import { defineAdapter } from "#adapter/define.ts";
import { adapterCacheDir } from "#core/store/paths.ts";
import { uninstallAdapters } from "./adapters.ts";

function adapter(id: string, uninstall?: (context: UninstallContext) => Promise<UninstallResult>) {
  return defineAdapter({
    id,
    displayName: id,
    artifactKinds: ["skill"],
    dispatch: { schemes: [id] },
    ...(uninstall === undefined ? {} : { uninstall }),
    connect: async () => {
      throw new Error("never connected");
    },
  });
}

describe("uninstallAdapters", () => {
  test("passes the dry run on and reports what each adapter with the hook removes", async () => {
    const seen: UninstallContext[] = [];
    const adapters = [
      adapter("plain"),
      adapter("hooks", async (context) => {
        seen.push(context);
        return { removed: ["/home/me/.tool/hooks.json"] };
      }),
    ];

    expect(await uninstallAdapters(true, { adapters })).toEqual([
      { id: "hooks", removed: ["/home/me/.tool/hooks.json"] },
    ]);
    await uninstallAdapters(false, { adapters });
    expect(seen.map(({ dryRun }) => dryRun)).toEqual([true, false]);
    expect(seen[0]?.cacheDir).toBe(adapterCacheDir("hooks"));
  });

  test("reports a failure, a malformed result and a timeout without stopping the others", async () => {
    let aborted = false;
    const adapters = [
      adapter("fails", async () => {
        throw new Error("permission denied");
      }),
      adapter("malformed", async () => ({}) as UninstallResult),
      adapter("hangs", ({ signal }) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise(() => {});
      }),
      adapter("works", async () => ({ removed: ["/home/me/.tool/rules.md"] })),
    ];

    const found = await uninstallAdapters(false, { adapters, timeoutMs: 50 });

    expect(found).toEqual([
      { id: "fails", removed: [], error: "permission denied" },
      { id: "malformed", removed: [], error: expect.stringContaining("removed") },
      { id: "hangs", removed: [], error: expect.stringContaining("did not finish") },
      { id: "works", removed: ["/home/me/.tool/rules.md"] },
    ]);
    expect(aborted).toBe(true);
  });
});
