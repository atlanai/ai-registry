import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { TARGETS } from "#packaging/targets.ts";
import { test } from "#test/kit/fixtures.ts";
import { renderInstaller, renderWindowsInstaller } from "./render.ts";

let scratch: string;
let made = 0;
test.beforeEach(({ tmp }) => {
  scratch = tmp;
});

/** One test renders and runs several times, so each gets its own folder. */
function folder(label: string): string {
  made += 1;
  const dir = join(scratch, `${label}-${made}`);
  mkdirSync(dir);
  return dir;
}

function binaries(body: (filename: string) => string | Uint8Array = (name) => name): string {
  const dir = folder("binaries");
  for (const target of TARGETS) {
    writeFileSync(join(dir, target.filename), body(target.filename));
  }
  return dir;
}

function render(overrides: Record<string, string> = {}): string {
  return renderInstaller({
    version: "1.2.3",
    origin: "https://releases.example.com/aireg",
    binaryDir: binaries(),
    ...overrides,
  });
}

function runSh(script: string, env: Record<string, string> = {}): number | null {
  const dir = folder("run");
  const file = join(dir, "install.sh");
  writeFileSync(file, script);
  return spawnSync("sh", [file], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: join(dir, "home"), ...env },
  }).status;
}

describe("the rendered installer", () => {
  test("pins a SHA-256 for every platform, checked before the binary runs", () => {
    const config = {
      version: "1.2.3",
      origin: "https://releases.example.com/aireg",
      binaryDir: binaries((name) => `binary-of-${name}`),
    };
    const sh = renderInstaller(config);
    const powershell = renderWindowsInstaller(config);
    for (const target of TARGETS) {
      const digest = createHash("sha256").update(`binary-of-${target.filename}`).digest("hex");
      const [has, lacks] = target.os === "windows" ? [powershell, sh] : [sh, powershell];
      expect(has, target.filename).toContain(digest);
      expect(lacks, target.filename).not.toContain(digest);
    }
    expect(powershell.indexOf("Get-FileHash")).toBeLessThan(
      powershell.indexOf("& $binary --setup"),
    );
  });

  // A `curl | sh` cut off mid-download must run nothing, so the body is one function sh cannot
  // half-accept. Windows runners do not ship POSIX sh.
  test.skipIf(process.platform === "win32")(
    "runs nothing when it is truncated",
    () => {
      const script = render();
      const withoutMarker = script.slice(0, script.lastIndexOf("installer_complete=true\n"));
      expect(withoutMarker).not.toBe(script);
      expect(runSh(withoutMarker)).not.toBe(0);
      expect(runSh(script.slice(0, Math.floor(script.length / 2)))).not.toBe(0);
      // Even the marker on its own, with the body cut short, is refused.
      expect(
        runSh(`${script.slice(0, Math.floor(script.length / 2))}\ninstaller_complete=true\n`),
      ).not.toBe(0);
    },
    30_000,
  );
});
