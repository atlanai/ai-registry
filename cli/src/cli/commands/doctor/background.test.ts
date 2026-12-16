import { expect, test } from "vitest";
import type { Background } from "./background.ts";
import { heldWhileUnsettled, settleable } from "./background.ts";
import type { Check, JobHealth } from "./result.ts";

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
    { name: "beta", ok: false, detail: "old", fix: "aireg self update --rollback" },
    { name: "gamma", ok: false, detail: "next", fix: "npx aireg@next job start job_a" },
    { name: "delta", ok: false, detail: "quoted", fix: `"aireg" job start job_a` },
    { name: "eps", ok: false, detail: "windows", fix: "aireg.cmd job start job_a" },
  ]);
  expect(checks.map((check) => check.fix)).toEqual([
    undefined,
    "chmod 700 ~/.aireg",
    undefined,
    undefined,
    undefined,
    undefined,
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

const daemon = (ok: boolean, detail: string, fix?: string): Check =>
  fix === undefined ? { name: "daemon", ok, detail } : { name: "daemon", ok, detail, fix };

test.each<[Check, boolean]>([
  [daemon(true, "running"), true],
  [daemon(false, "not running", "aireg daemon start"), true],
  [daemon(false, "older", "aireg daemon start"), true],
  [daemon(false, "newer", "aireg self update"), false],
  [daemon(false, "newer, on a build that cannot update"), false],
  [daemon(false, "busy", "aireg logs --daemon --since 1h --level warn --tail 100"), false],
  [daemon(false, "another program answers at its socket"), false],
])("holds fixes only while `aireg daemon start` cannot settle %o", (check, expected) => {
  expect(settleable(check)).toBe(expected);
});
