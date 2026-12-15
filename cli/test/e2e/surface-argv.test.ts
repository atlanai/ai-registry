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

  // closest() is unit tested; these check it is wired to commands and to options.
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
  test.for([
    {
      failure: "a failure before the command starts",
      hook: 'process.cwd=()=>{throw new Error("ENOENT: no such file or directory, uv_cwd")}',
      error: "uv_cwd",
    },
    {
      failure: "a stray failure",
      hook: 'const on=process.stdout.on;process.stdout.on=function(e,f){if(e==="error")setTimeout(()=>{throw new Error("stray")});return on.call(this,e,f)}',
      error: "stray",
    },
  ])("reports $failure without a stack trace", async ({ hook, error }, { aireg }) => {
    const ran = await aireg(["--json", "status"], {
      node: ["--import", `data:text/javascript,${hook}`],
    });
    expect(ran.code).toBe(1);
    expect(JSON.parse(ran.stdout)).toMatchObject({
      ok: false,
      error: { code: "error", message: expect.stringContaining(error) },
    });
    expect(ran.stderr).not.toMatch(/\n\s+at /);
  });
});
