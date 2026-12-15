import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { fakeExec } from "#test/kit/fake-exec.ts";
import { test } from "#test/kit/fixtures.ts";
import { expectMode } from "#test/kit/mode.ts";
import type { ServiceSpec } from "./model.ts";
import { renderUnit, systemdBackend } from "./systemd.ts";

function spec(home: string, suffix = ""): ServiceSpec {
  return {
    suffix,
    daemon: ["/home/u/.aireg/bin/aireg", "--internal-daemon"],
    starter: ["/home/u/.aireg/bin/aireg", "daemon", "start"],
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    stderrLog: "/home/u/.aireg/logs/daemon-stderr.log",
    home,
    configHome: join(home, ".config"),
    uid: 1000,
  };
}

describe("renderUnit", () => {
  test("refuses a value that would end the line", () => {
    expect(() => renderUnit({ ...spec("/home/u"), env: { PATH: "/a\nExecStart=/evil" } })).toThrow(
      /line break/,
    );
  });
});

describe("systemdBackend", () => {
  let home: string;
  const unitPath = () => join(home, ".config", "systemd", "user", "aireg-daemon.service");

  test.beforeEach(async ({ tmp }) => {
    home = tmp;
  });
  test("writes the unit, reloads, enables and restarts it", async () => {
    const fake = fakeExec();
    await systemdBackend(spec(home), fake.exec).install();
    await expectMode(unitPath(), 0o644);
    expect(await readFile(unitPath(), "utf8")).toBe(renderUnit(spec(home)));
    expect(fake.calls).toEqual([
      "systemctl --user show-environment",
      "systemctl --user daemon-reload",
      "systemctl --user enable aireg-daemon.service",
      "systemctl --user restart aireg-daemon.service",
    ]);
  });

  test("disables, deletes and reloads on uninstall", async () => {
    const fake = fakeExec();
    const backend = systemdBackend(spec(home), fake.exec);
    await backend.install();
    fake.calls.length = 0;
    expect(await backend.uninstall()).toBe(true);
    expect(fake.calls).toEqual([
      "systemctl --user is-enabled aireg-daemon.service",
      "systemctl --user disable --now aireg-daemon.service",
      "systemctl --user daemon-reload",
    ]);
    await expect(stat(unitPath())).rejects.toMatchObject({ code: "ENOENT" });
    fake.answer("systemctl --user is-enabled aireg-daemon.service", { code: 1 });
    expect(await backend.uninstall()).toBe(false);
  });
});
