import { expect, test } from "vitest";
import type { Background } from "./background.ts";
import { heldWhileUnsettled, settleable } from "./background.ts";
import type { Check, JobHealth } from "./result.ts";

const job = (fix: string) => ({ id: "job_a", fix }) as JobHealth;

const newerDaemon: Check = {
  name: "daemon",
  ok: false,
  detail: "9.0.0 is running, newer",
  fix: "aireg self update",
};

const newer: Background = {
  daemon: newerDaemon,
  checks: [
    newerDaemon,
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
    { name: "updates", ok: true, detail: "1.2.0 is available", fix: "aireg self update" },
    { name: "gamma", ok: false, detail: "next", fix: "npx aireg@next job start job_a" },
    { name: "delta", ok: false, detail: "quoted", fix: `"aireg" job start job_a` },
    { name: "eps", ok: false, detail: "windows", fix: "aireg.cmd job start job_a" },
    { name: "zeta", ok: false, detail: "powershell", fix: "aireg.ps1 job start job_a" },
  ]);
  expect(checks.map((check) => check.fix)).toEqual([
    undefined,
    "chmod 700 ~/.aireg",
    undefined,
    undefined,
    "aireg self update",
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
  const running = { name: "daemon", ok: true, detail: "running" };
  const { checks, jobs } = heldWhileUnsettled({ ...newer, daemon: running }, others);
  expect(checks).toEqual([...others, ...newer.checks]);
  expect(jobs).toEqual(newer.jobs);
});

test("offers no update while the daemon is busy, since the update would stop it", () => {
  const busy: Check = {
    name: "daemon",
    ok: false,
    detail: "may be busy",
    fix: "aireg logs --daemon --since 1h --level warn --tail 100",
  };
  const updates = {
    name: "updates",
    ok: true,
    detail: "1.2.0 is available",
    fix: "aireg self update",
  };
  const { checks } = heldWhileUnsettled({ daemon: busy, checks: [busy], jobs: [] }, [updates]);
  expect(checks.map((check) => check.fix)).toEqual([undefined, busy.fix]);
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
