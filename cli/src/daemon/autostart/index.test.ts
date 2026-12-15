import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";
import { fakeExec } from "#test/kit/fake-exec.ts";
import { test } from "#test/kit/fixtures.ts";
import { disableAutostart, enableAutostart, refreshAutostart, serviceSpec } from "./index.ts";
import { renderPlist } from "./launchd.ts";

async function standalone(
  aireg: string,
): Promise<{ version: string; current: string; shim: string }> {
  const version = join(aireg, "cli", "1.2.3", "aireg");
  await mkdir(join(aireg, "cli", "1.2.3"), { recursive: true, mode: 0o700 });
  await writeFile(version, "binary\n");
  await symlink("1.2.3", join(aireg, "cli", "current"));
  await mkdir(join(aireg, "bin"), { recursive: true, mode: 0o700 });
  await writeFile(join(aireg, "bin", "aireg"), "#!/bin/sh\n");
  return {
    version,
    current: join(aireg, "cli", "current", "aireg"),
    shim: join(aireg, "bin", "aireg"),
  };
}

const unix = describe.skipIf(process.platform === "win32");

unix("autostart", () => {
  test.beforeEach(({ home: _ }) => {
    vi.stubEnv("AIREG_HOME", "");
    vi.stubEnv("XDG_CONFIG_HOME", "");
    vi.stubEnv("PATH", "/opt/tools/bin:/usr/bin:/bin");
  });

  describe("serviceSpec", () => {
    test("names the binary under current rather than a versioned one or the shim", async ({
      home,
    }) => {
      const install = await standalone(home.aireg);
      const spec = serviceSpec({
        platform: "darwin",
        entry: install.version,
        uid: 501,
        accountHome: home.dir,
      });
      expect(spec.daemon).toEqual([install.current, "--internal-daemon"]);
      expect(spec.starter).toEqual([install.current, "daemon", "start"]);
      expect(spec).toMatchObject({
        suffix: "",
        env: { PATH: "/opt/tools/bin:/usr/bin:/bin" },
        home: home.dir,
        configHome: join(home.dir, ".config"),
      });
    });

    test("names the fixed macOS copy over current", async ({ home }) => {
      const install = await standalone(home.aireg);
      const stable = join(home.aireg, "cli", "aireg");
      await writeFile(stable, "binary\n");
      const options = { entry: install.version, uid: 501, accountHome: home.dir };
      expect(serviceSpec({ ...options, platform: "darwin" }).daemon[0]).toBe(stable);
      expect(serviceSpec({ ...options, platform: "linux" }).daemon[0]).toBe(install.current);
    });
  });

  test("hands a running daemon over, then does nothing the second time", async ({ home }) => {
    const fake = fakeExec({ "systemctl --user is-enabled aireg-daemon.service": { code: 1 } });
    const stop = vi.fn(async () => {});
    const options = {
      platform: "linux" as const,
      entry: "/bin/registry",
      exec: fake.exec,
      accountHome: home.dir,
    };

    const first = await enableAutostart(stop, options);
    expect(first).toMatchObject({
      changed: true,
      state: { mechanism: "systemd", registered: true },
    });
    expect(stop).toHaveBeenCalledTimes(1);

    fake.answer("systemctl --user is-enabled aireg-daemon.service", { code: 0 });
    const second = await enableAutostart(stop, options);
    expect(second?.changed).toBe(false);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  describe("refreshAutostart", () => {
    const plist = (home: string) => join(home, "Library", "LaunchAgents", "sh.aireg.daemon.plist");
    async function shimDefinition(
      home: { dir: string; aireg: string },
      shim: string,
      entry: string,
    ) {
      const spec = serviceSpec({ platform: "darwin", entry, uid: 501, accountHome: home.dir });
      const old = { ...spec, daemon: [shim, "--internal-daemon"] };
      await mkdir(join(home.dir, "Library", "LaunchAgents"), { recursive: true });
      await writeFile(plist(home.dir), renderPlist(old));
    }

    test("moves a definition running current onto the fixed macOS copy", async ({ home }) => {
      const install = await standalone(home.aireg);
      await shimDefinition(home, install.current, install.version);
      const stable = join(home.aireg, "cli", "aireg");
      await writeFile(stable, "binary\n");
      const options = {
        platform: "darwin" as const,
        entry: install.version,
        exec: fakeExec().exec,
        uid: 501,
        accountHome: home.dir,
      };
      expect(await refreshAutostart(options)).toBe(true);
      expect(await readFile(plist(home.dir), "utf8")).toContain(`<string>${stable}</string>`);
      expect(await refreshAutostart(options)).toBe(false);
    });

    test("never turns autostart on", async ({ home }) => {
      const install = await standalone(home.aireg);
      const fake = fakeExec();
      const options = {
        platform: "darwin" as const,
        entry: install.version,
        exec: fake.exec,
        uid: 501,
        accountHome: home.dir,
      };
      expect(await refreshAutostart(options)).toBe(false);
      await expect(readFile(plist(home.dir), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  test("disables idempotently", async ({ home }) => {
    const fake = fakeExec();
    const options = {
      platform: "linux" as const,
      entry: "/bin/registry",
      exec: fake.exec,
      accountHome: home.dir,
    };
    await enableAutostart(async () => {}, options);
    expect((await disableAutostart(options))?.changed).toBe(true);
    fake.answer("systemctl --user is-enabled aireg-daemon.service", { code: 1 });
    expect((await disableAutostart(options))?.changed).toBe(false);
  });
});
