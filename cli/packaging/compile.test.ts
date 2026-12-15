import { describe, expect, test } from "vitest";
import { compileArgs } from "./compile.ts";
import { findTarget, type Target } from "./targets.ts";

function need(os: string, arch: string): Target {
  const found = findTarget(os, arch);
  if (found === undefined) throw new Error(`${os}/${arch} is not in the matrix`);
  return found;
}

const TARGET = need("linux", "arm64");

function args(overrides: Partial<Parameters<typeof compileArgs>[0]> = {}): string[] {
  return compileArgs({
    target: TARGET,
    version: "1.2.3",
    origin: "https://releases.example.com/aireg",
    keyring: "k1:AAAA",
    outFile: "/out/aireg-linux-arm64",
    ...overrides,
  });
}

describe("compileArgs", () => {
  test("compiles the entrypoint for the requested Bun target", () => {
    // The entry is a literal, not the constant: a stale entry path is the whole risk.
    expect(args()).toEqual([
      "build",
      "--compile",
      "--target=bun-linux-arm64",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--define",
      '__VERSION__="1.2.3"',
      "--define",
      '__RELEASE_ORIGIN__="https://releases.example.com/aireg"',
      "--define",
      '__RELEASE_KEYRING__="k1:AAAA"',
      "--define",
      '__COMMIT__=""',
      "--outfile=/out/aireg-linux-arm64",
      "src/main.ts",
    ]);
  });

  test("quotes stamped values so a define cannot be read as an expression", () => {
    expect(args({ origin: 'https://evil"; run()' })).toContain(
      '__RELEASE_ORIGIN__="https://evil\\"; run()"',
    );
    expect(args({ keyring: "" })).toContain('__RELEASE_KEYRING__=""');
  });
});
