import { expect, test } from "vitest";
import { jobsCheck } from "./jobs.ts";
import type { JobHealth } from "./result.ts";

const lastHour = { runs: 1, watch: 0, changed: 0, failed: 1 };
const failing = {
  id: "job_a",
  name: "acme",
  enabled: true,
  lastHour,
  failing: 3,
  problem: "failing",
  fix: "aireg job runs run_1 && aireg logs --daemon --grep run_1",
} as JobHealth;
const disabled = { id: "job_b", name: "beta", enabled: false, lastHour, failing: 0 } as JobHealth;

test("never switches a disabled job back on in the fix for a job in trouble", () => {
  const check = jobsCheck({ jobs: [failing, disabled] }, false);
  expect(check).toMatchObject({ ok: false, fix: failing.fix });
  expect(check.detail).toContain("1 job disabled");
});

test("suggests switching a disabled job back on while no job has a problem", () => {
  expect(jobsCheck({ jobs: [disabled] }, false).fix).toBe("aireg job enable job_b");
});
