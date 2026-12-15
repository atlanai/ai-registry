import { describe, expect } from "vitest";
import { fileTest as test } from "#test/kit/fixtures.ts";

// Each case here is refused, or only reads, so the rows of one test run at once.
describe("the command line", () => {
  test("fails bare aireg with the same exit status in text and JSON", async ({ aireg }) => {
    const [bare, json] = await Promise.all([aireg([]), aireg(["--json"])]);
    expect(bare.code).toBe(2);
    expect(bare.stdout.trimEnd().split("\n").at(-1)).toMatch(/^Run `aireg --help` for examples/);
    expect(json.code).toBe(2);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: false,
      error: { code: "usage", message: "No command given." },
    });
  });

  // The --log-level rows check a global's value is never taken as the subcommand.
  test("takes the global flags anywhere, and refuses bad combinations", async ({ aireg }) => {
    const taken = [
      ["targets", "--log-level", "debug"],
      ["--log-level", "debug", "targets"],
      ["targets", "--log-level=debug"],
      ["targets", "-q"],
      ["--quiet", "targets"],
      ["targets", "--no-color"],
      ["--color", "never", "targets"],
      ["targets", "--color=always"],
    ];
    const refused = [
      [["targets", "-q", "--verbose"], "--quiet and --verbose cannot be used together"],
      [["--no-color", "targets", "--color", "always"], "--color and --no-color cannot be"],
      [["targets", "--color", "blue"], '--color takes auto, always or never, not "blue"'],
      [["config", "path", "--log-level"], "--log-level needs a value."],
      [["targets", "--log-level", "loud"], "--log-level takes trace, debug, info, warn, error"],
    ] as const;
    const [ran, refusals] = await Promise.all([
      Promise.all(taken.map((argv) => aireg(argv))),
      Promise.all(refused.map(([argv]) => aireg([...argv]))),
    ]);
    for (const [at, argv] of taken.entries()) {
      expect(ran[at]?.code, argv.join(" ")).toBe(0);
      expect(ran[at]?.stdout, argv.join(" ")).toContain("claude-code");
    }
    for (const [at, [argv, refusal]] of refused.entries()) {
      expect(refusals[at]?.code, argv.join(" ")).toBe(2);
      expect(refusals[at]?.stderr, argv.join(" ")).toContain(refusal);
    }
  });

  test("suggests the closest name and runs nothing", async ({ aireg }) => {
    const [typo, option] = await Promise.all([
      aireg(["instal"]),
      aireg(["add", "--dryrun", "kit"]),
    ]);
    expect(typo.code).toBe(2);
    expect(typo.stderr).toContain("Did you mean `aireg install`?");
    expect(option.stderr).toContain("Did you mean `--dry-run`?");
  });

  // Usage and failure are different answers: a script can retry on one.
  test("exits 2 for a usage error and 1 for a real one", async ({ aireg }) => {
    const usage = [
      ["config", "get"],
      ["config", "frobnicate"],
      ["registry", "remove"],
      ["job", "runs", "list"],
      ["add"],
      ["add", "--bogus", "x"],
      ["status", "extra"],
      ["list", "lint", "extra"],
      ["unlock", "id", "extra"],
      ["logs", "--tail", "x"],
      ["console"],
      ["frobnicate"],
    ];
    const [ran, missing] = await Promise.all([
      Promise.all(usage.map((argv) => aireg(argv))),
      aireg(["list", "nosuch"]),
    ]);
    for (const [at, argv] of usage.entries()) expect(ran[at]?.code, argv.join(" ")).toBe(2);
    // The command line was fine; what it names does not exist.
    expect(missing.code).toBe(1);
  });
});

describe("starting up", () => {
  test("reports a failure before the command starts without a stack trace", async ({ aireg }) => {
    const hook = 'process.cwd=()=>{throw new Error("ENOENT: no such file or directory, uv_cwd")}';
    const ran = await aireg(["--json", "status"], {
      node: ["--import", `data:text/javascript,${hook}`],
    });
    expect(ran.code).toBe(1);
    expect(JSON.parse(ran.stdout)).toMatchObject({
      ok: false,
      error: { code: "error", message: expect.stringContaining("uv_cwd") },
    });
    expect(ran.stderr).not.toMatch(/\n\s+at /);
  });

  test("reports an old Node.js without a stack trace", async ({ aireg }) => {
    const hook = 'Object.defineProperty(process.versions,"node",{value:"22.18.0"})';
    const ran = await aireg(["--version"], { node: ["--import", `data:text/javascript,${hook}`] });
    expect(ran.code).toBe(1);
    expect(ran.stderr).toContain(
      "error: aireg requires Node.js ^22.23.4 || ^24.22.1 || >=26.12.1; this is 22.18.0.",
    );
    expect(ran.stderr).toContain("Install a supported Node.js version");
    expect(ran.stderr).not.toContain("standalone");
    expect(ran.stderr).not.toMatch(/\n\s+at /);
  });
});
