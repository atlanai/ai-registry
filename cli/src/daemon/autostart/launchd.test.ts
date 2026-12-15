import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { fakeExec } from "#test/kit/fake-exec.ts";
import { test } from "#test/kit/fixtures.ts";
import { expectMode } from "#test/kit/mode.ts";
import { launchdBackend, renderPlist } from "./launchd.ts";
import type { ServiceSpec } from "./model.ts";

function spec(home: string, suffix = ""): ServiceSpec {
  return {
    suffix,
    daemon: ["/Users/u/.aireg/bin/aireg", "--internal-daemon"],
    starter: ["/Users/u/.aireg/bin/aireg", "daemon", "start"],
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    stderrLog: "/Users/u/.aireg/logs/daemon-stderr.log",
    home,
    configHome: join(home, ".config"),
    uid: 501,
  };
}

describe("launchdBackend", () => {
  let home: string;
  const plistPath = () => join(home, "Library", "LaunchAgents", "sh.aireg.daemon.plist");

  test.beforeEach(async ({ tmp }) => {
    home = tmp;
  });

  test("writes a user-only-writable agent and bootstraps it into the gui domain", async () => {
    const fake = fakeExec({
      "launchctl print gui/501/sh.aireg.daemon": { code: 113 },
    });
    await launchdBackend(spec(home), fake.exec).install();
    await expectMode(plistPath(), 0o644);
    expect(await readFile(plistPath(), "utf8")).toBe(renderPlist(spec(home)));
    expect(fake.calls).toEqual([
      "launchctl print gui/501/sh.aireg.daemon",
      "launchctl enable gui/501/sh.aireg.daemon",
      `launchctl bootstrap gui/501 ${plistPath()}`,
    ]);
  });

  test("boots out and deletes on uninstall, and reports no change the second time", async () => {
    const fake = fakeExec();
    const backend = launchdBackend(spec(home), fake.exec);
    await backend.install();
    fake.calls.length = 0;
    expect(await backend.uninstall()).toBe(true);
    expect(fake.calls).toContain("launchctl bootout gui/501/sh.aireg.daemon");
    await expect(stat(plistPath())).rejects.toMatchObject({ code: "ENOENT" });
    fake.answer("launchctl print gui/501/sh.aireg.daemon", { code: 113 });
    expect(await backend.uninstall()).toBe(false);
  });
});
