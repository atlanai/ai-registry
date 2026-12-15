import { describe, expect } from "vitest";
import { fileTest as test } from "#test/kit/fixtures.ts";

describe("aireg's own settings", () => {
  test("keeps both of two settings written at once", async ({ aireg }) => {
    for (let round = 0; round < 2; round += 1) {
      const namespace = `kit/round-${round}`;
      const [paused, named] = await Promise.all([
        aireg(["config", "set", "paused", round % 2 === 0 ? "true" : "false"]),
        aireg(["config", "set", "defaults.namespace", namespace]),
      ]);
      expect([paused.code, named.code], paused.stderr + named.stderr).toEqual([0, 0]);
      expect((await aireg(["config", "get", "paused"])).stdout.trim()).toBe(
        String(round % 2 === 0),
      );
      expect((await aireg(["config", "get", "defaults.namespace"])).stdout.trim()).toBe(namespace);
    }
    expect((await aireg(["config", "set", "paused", "false"])).code).toBe(0);
  }, 120_000);

  // --json must not reuse the text stringifier, or `paused` comes back as "false" and any
  // `if (data.paused)` is true.
  test("keeps paused a boolean, in --json and on the way in", async ({ aireg }) => {
    const set = await aireg(["config", "set", "paused", "false", "--json"]);
    expect(JSON.parse(set.stdout).data).toEqual({ key: "paused", value: false });
    const bad = await aireg(["config", "set", "paused", "yes"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('`paused` takes true or false, not "yes".');

    const [listed, got, text] = await Promise.all([
      aireg(["config", "list", "--json"]),
      aireg(["config", "get", "paused", "--json"]),
      aireg(["config", "get", "paused"]),
    ]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout).data.paused).toBe(false);
    expect(JSON.parse(got.stdout).data.value).toBe(false);
    // Still a bare word in text, so `$(aireg config get paused)` works.
    expect(text.stdout.trim()).toBe("false");
  });
});
