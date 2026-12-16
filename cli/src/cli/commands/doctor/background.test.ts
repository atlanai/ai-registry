import { expect, test } from "vitest";
import { heldWhileUnsettled } from "./background.ts";
import type { JobHealth } from "./result.ts";

const job = (fix: string) => ({ id: "job_a", fix }) as JobHealth;

test("offers no command that would replace a newer daemon, whichever check carries it", () => {
  const { checks, jobs } = heldWhileUnsettled({
    checks: [
      { name: "daemon", ok: false, detail: "9.0.0 is running, newer", fix: "aireg self update" },
      {
        name: "autostart",
        ok: false,
        detail: "starts a different install",
        fix: "aireg daemon autostart on",
      },
      { name: "home", ok: false, detail: "writable by others", fix: "chmod 700 ~/.aireg" },
      {
        name: "jobs",
        ok: false,
        detail: "failing",
        fix: "aireg job runs run_1 && aireg logs --daemon --grep run_1",
      },
    ],
    jobs: [
      job("aireg job runs run_1 && aireg logs --daemon --grep run_1"),
      job("aireg job runs run_2"),
    ],
  });
  expect(checks.map((check) => check.fix)).toEqual([
    "aireg self update",
    undefined,
    "chmod 700 ~/.aireg",
    "aireg logs --daemon --grep run_1",
  ]);
  expect(jobs.map((each) => each.fix)).toEqual(["aireg logs --daemon --grep run_1", undefined]);
});

test("keeps every fix while `aireg daemon start` can settle the daemon", () => {
  const found = {
    checks: [
      { name: "daemon", ok: false, detail: "not running", fix: "aireg daemon start" },
      { name: "autostart", ok: true, detail: "off", fix: "aireg daemon autostart on" },
    ],
    jobs: [job("aireg job runs run_1")],
  };
  expect(heldWhileUnsettled(found)).toEqual(found);
});
