import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { TARGETS } from "#packaging/targets.ts";
import { test } from "#test/kit/fixtures.ts";
import { renderInstaller, renderTemplate, renderWindowsInstaller } from "./render.ts";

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

function runSh(script: string): number | null {
  const dir = folder("run");
  const file = join(dir, "install.sh");
  writeFileSync(file, script);
  return spawnSync("sh", [file], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: join(dir, "home") },
  }).status;
}

describe("renderTemplate", () => {
  // A renamed placeholder would otherwise render a script whose checksum
  // comparison can never match, and only in the field.
  test("fails on a value no placeholder consumed", () => {
    expect(() => renderTemplate("a {{Used}}", { Used: "x", Stale: "y" })).toThrow(
      /never used Stale/,
    );
  });
});

describe("renderInstaller", () => {
  test("pins the version, origin and derived download URL", () => {
    const script = render();
    expect(script).toContain('VERSION="1.2.3"');
    expect(script).toContain('ORIGIN="https://releases.example.com/aireg"');
    expect(script).toContain(
      '--output "$stage_dir/$2" "https://releases.example.com/aireg/artifacts/v1.2.3/$1"',
    );
    expect(script).not.toContain("<no value>");
    expect(script).not.toMatch(/\{\{|\}\}/);
  });

  test("pins a SHA-256 for every platform, each in its own installer", () => {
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
  });

  test("refuses an origin or version it cannot derive a URL from", () => {
    for (const bad of [
      { origin: "http://releases.example.com/aireg" },
      { origin: 'https://releases.example.com/cli";whoami' },
      { origin: "https://releases.example.com/cli?x=1" },
      { version: "latest" },
      { version: "../../etc" },
    ]) {
      expect(() => render(bad), JSON.stringify(bad)).toThrow(/https origin|exact version/);
    }
  });
});

describe("renderWindowsInstaller", () => {
  function renderWindows(): string {
    return renderWindowsInstaller({
      version: "1.2.3",
      origin: "https://releases.example.com/aireg",
      binaryDir: binaries(),
    });
  }

  test("pins the version, origin and download URL, and leaves no placeholder", () => {
    const script = renderWindows();
    expect(script).toContain("$Version = '1.2.3'");
    expect(script).toContain("$Origin = 'https://releases.example.com/aireg'");
    expect(script).toContain(
      '-Uri "https://releases.example.com/aireg/artifacts/v1.2.3/$Name-windows-$arch.exe"',
    );
    expect(script).not.toMatch(/\{\{|\}\}/);
  });

  test("checks the binary's hash before it hands over the install", () => {
    const script = renderWindows();
    expect(script.indexOf("Get-FileHash")).toBeLessThan(script.indexOf("& $binary --setup"));
  });
});

// install.sh is checked with POSIX sh and bash, which Windows runners do not ship as `sh`.
describe.skipIf(process.platform === "win32")("the rendered installer", () => {
  test("is valid POSIX sh", () => {
    expect(() => execFileSync("sh", ["-n"], { input: render() })).not.toThrow();
    expect(() => execFileSync("bash", ["-n"], { input: render() })).not.toThrow();
  }, 30_000);

  // A `curl | sh` cut off mid-download must run nothing. The whole body is one
  // function precisely so sh cannot accept the definitions it has read so far.
  test("runs nothing when it is truncated", () => {
    const script = render();
    const withoutMarker = script.slice(0, script.lastIndexOf("installer_complete=true\n"));
    expect(withoutMarker).not.toBe(script);
    expect(runSh(withoutMarker)).not.toBe(0);
    expect(runSh(script.slice(0, Math.floor(script.length / 2)))).not.toBe(0);
    // Even the marker on its own, with the body cut short, is refused.
    expect(
      runSh(`${script.slice(0, Math.floor(script.length / 2))}\ninstaller_complete=true\n`),
    ).not.toBe(0);
  }, 30_000);
});
