import { expect, test } from "vitest";
import type { Background } from "./background.ts";
import { heldWhileUnsettled } from "./background.ts";
import type { JobHealth } from "./result.ts";

const job = (fix: string) => ({ id: "job_a", fix }) as JobHealth;

const newer: Background = {
  settleable: false,
  checks: [
    { name: "daemon", ok: false, detail: "9.0.0 is running, newer", fix: "aireg self update" },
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
};

test("offers no command that would replace a newer daemon, whichever check carries it", () => {
  const { checks, jobs } = heldWhileUnsettled(newer, [
    // Named like doctor's own check, so the verdict must not be looked up by name.
    { name: "daemon", ok: true, detail: "an adapter's own daemon" },
    {
      name: "autostart",
      ok: false,
      detail: "starts a different install",
      fix: "aireg daemon autostart on",
    },
    { name: "home", ok: false, detail: "writable by others", fix: "chmod 700 ~/.aireg" },
    {
      name: "acme",
      ok: false,
      detail: "signed out",
      fix: "sh -c 'aireg logs && aireg auth login acme'",
    },
  ]);
  expect(checks.map((check) => check.fix)).toEqual([
    undefined,
    undefined,
    "chmod 700 ~/.aireg",
    undefined,
    "aireg self update",
    "aireg logs --daemon --grep run_1",
  ]);
  expect(jobs.map((each) => each.fix)).toEqual(["aireg logs --daemon --grep run_1", undefined]);
});

test("keeps every fix while `aireg daemon start` can settle the daemon", () => {
  const others = [{ name: "autostart", ok: true, detail: "off", fix: "aireg daemon autostart on" }];
  const { checks, jobs } = heldWhileUnsettled({ ...newer, settleable: true }, others);
  expect(checks).toEqual([...others, ...newer.checks]);
  expect(jobs).toEqual(newer.jobs);
});
