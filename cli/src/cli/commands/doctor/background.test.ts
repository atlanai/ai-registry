import { expect, test, vi } from "vitest";
import { emptyRegistryConfig } from "#core/config/model.ts";
import { background } from "./background.ts";

vi.mock("#core/config/repository.ts", () => ({
  readConfig: vi.fn(async () => emptyRegistryConfig()),
}));
vi.mock("./daemon.ts", async (actual) => ({
  ...(await actual<typeof import("./daemon.ts")>()),
  daemonCheck: vi.fn(async () => ({
    name: "daemon",
    ok: false,
    detail: "9.0.0 is running, newer",
  })),
}));
vi.mock("./jobs.ts", async (actual) => ({
  ...(await actual<typeof import("./jobs.ts")>()),
  readJobHealth: vi.fn(async () => ({
    jobs: [
      {
        id: "job_a",
        name: "a",
        enabled: true,
        lastHour: { runs: 3, watch: 0, changed: 0, failed: 3 },
        failing: 3,
        problem: "failing",
        fix: "aireg job runs run_1 && aireg logs --daemon --grep run_1",
      },
    ],
  })),
}));

test("offers no job command while a newer daemon runs, since each would replace it", async () => {
  const { checks, jobs } = await background();
  expect(jobs[0]?.fix).toBe("aireg logs --daemon --grep run_1");
  expect(checks.find((check) => check.name === "jobs")?.fix).toBe(
    "aireg logs --daemon --grep run_1",
  );
});
