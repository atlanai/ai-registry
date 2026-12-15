import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";
import { fakeExec } from "#test/kit/fake-exec.ts";
import { test } from "#test/kit/fixtures.ts";
import { refreshAutostart, serviceSpec } from "./index.ts";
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
    test("names a second HOME apart from the account's own, and carries its home", ({ home }) => {
      const spec = serviceSpec({
        platform: "darwin",
        entry: "/bin/registry",
        accountHome: "/Users/real",
      });
      expect(spec.suffix).toMatch(/^[0-9a-f]{16}$/);
      expect(spec.env.AIREG_HOME).toBe(home.aireg);
    });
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

    test("leaves a definition that runs another install alone", async ({ home }) => {
      const install = await standalone(home.aireg);
      await shimDefinition(home, "/opt/other/aireg", install.version);
      const before = await readFile(plist(home.dir), "utf8");
      const options = {
        platform: "darwin" as const,
        entry: install.version,
        exec: fakeExec().exec,
        uid: 501,
        accountHome: home.dir,
      };
      expect(await refreshAutostart(options)).toBe(false);
      expect(await readFile(plist(home.dir), "utf8")).toBe(before);
    });
  });
});
