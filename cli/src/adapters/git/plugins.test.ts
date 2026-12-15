import { describe, expect, test } from "vitest";
import { pluginFetcher } from "./plugins.ts";

const fetcher = pluginFetcher(
  { cacheDir: () => "", exclusive: (_key, run) => run() },
  { timeoutMs: 1000 },
  [],
  [],
);
const plugin = (type: string, location: string) => ({
  name: "far",
  type,
  location,
  path: undefined,
  ref: undefined,
  sha: undefined,
});

describe("pluginFetcher", () => {
  test("refuses a path that leaves the repository", async () => {
    await expect(
      fetcher({ ...plugin("git-subdir", "file:///tmp/none"), path: "../outside" }),
    ).rejects.toThrow("is not a folder inside the repository");
  });
});
