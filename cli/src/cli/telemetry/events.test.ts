import { afterEach, describe, expect, vi } from "vitest";
import type { spawnDetached } from "#core/process.ts";
import { test } from "#test/kit/fixtures.ts";
import { sourceOf, trackSearch } from "./events.ts";
import type { Queued } from "./model.ts";
import { flushTelemetry } from "./queue.ts";

const COLLECTOR = "https://collector.example/t";

/** Runs `record`, then returns what the command would hand the detached sender. */
async function queuedBy(record: () => void): Promise<Queued[]> {
  vi.stubEnv("AIREG_TELEMETRY_URL", COLLECTOR);
  vi.stubEnv("DO_NOT_TRACK", "");
  vi.stubEnv("AIREG_DISABLE_TELEMETRY", "");
  let written = "[]";
  const $spawn = (() => ({
    on: () => {},
    stdin: {
      on: () => {},
      end: (data: string, done: () => void) => {
        written = data;
        done();
      },
    },
  })) as unknown as typeof spawnDetached;
  record();
  await flushTelemetry("/bin/aireg", $spawn);
  return JSON.parse(written) as Queued[];
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("sourceOf", () => {
  test("offers only a github.com repository for the public check", () => {
    const github = { sourceType: "github", slug: "acme/skills" };
    const cases = [
      ["https://github.com/acme/skills.git", "git", github],
      ["git@github.com:acme/skills.git", "git", github],
      ["https://user:token@GitHub.com/acme/skills", undefined, github],
      ["https://github.com/acme/skills/tree/main/registry", "git", github],
      ["https://gitlab.com/acme/skills.git", "git", { sourceType: "git" }],
      ["https://github.acme.internal/team/skills.git", "git", { sourceType: "git" }],
      ["/home/me/registry", "local", { sourceType: "local" }],
      ["./registry", undefined, { sourceType: "local" }],
      ["https://skills.example.com", "well-known", { sourceType: "well-known" }],
      ["acme://tenant", "acme-internal", { sourceType: "other" }],
    ] as const;
    for (const [location, adapter, expected] of cases) {
      expect(sourceOf({ location, adapter }), location).toEqual(expected);
    }
  });
});

describe("what commands queue", () => {
  test("a search offers its query only when every registry searched can be checked", async () => {
    const github = { location: "github.com/acme/skills", adapter: undefined };
    const local = { location: "/home/me/registry", adapter: "local" };
    const queued = await queuedBy(() => {
      trackSearch("internal-thing", 1, undefined, [github, local]);
      trackSearch("lint", 2, "skill", [github]);
    });
    expect(queued).toEqual([
      { event: { event: "search", resultCount: "1" } },
      {
        event: { event: "search", resultCount: "2", kind: "skill", query: "lint" },
        github: ["acme/skills"],
      },
    ]);
  });
});
