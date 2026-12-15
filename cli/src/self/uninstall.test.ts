import { describe, expect, vi } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { footprint } from "./uninstall.ts";

// Never the real CLI: its path is wherever this machine happens to run it from.
const machine = vi.hoisted(() => ({ entry: undefined as string | undefined }));

vi.mock("#core/release/launch.ts", () => ({ runningEntry: () => machine.entry }));

// Nor this machine's Windows user PATH, which PowerShell takes a second or two to read.
vi.mock("./windows-path.ts", async (actual) => ({
  ...(await actual<typeof import("./windows-path.ts")>()),
  userPathHas: async () => false,
}));

describe("footprint", () => {
  test("keeps a folder that holds the home, and a CLI aireg did not install", async ({ home }) => {
    machine.entry = "/usr/local/lib/node_modules/aireg/bin/aireg.mjs";
    const env = { ...home.env, AIREG_USER_SCOPE: home.dir };

    const found = await footprint(env);

    expect(found.folders).toEqual([]);
    expect(found.kept).toEqual([home.dir, machine.entry]);
  });
});
