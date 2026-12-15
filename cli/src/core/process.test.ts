import { access, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { exec } from "./process.ts";

describe.skipIf(process.platform === "win32")("exec", () => {
  test("never runs a command found through a relative PATH entry, as in a registry checkout", async ({
    tmp: dir,
  }) => {
    await mkdir(join(dir, "bin"));
    await writeFile(join(dir, "bin", "planted"), "#!/bin/sh\necho planted\n", { mode: 0o755 });
    const ran = await exec("planted", [], {
      timeoutMs: 5_000,
      cwd: dir,
      env: { ...process.env, PATH: `bin${delimiter}${process.env.PATH ?? ""}` },
    });
    expect(ran.code).toBe(127);
  });

  test("runs nothing when no folder on PATH is absolute", async ({ tmp: dir }) => {
    const marker = join(dir, "planted.ran");
    // A redirect, which needs nothing on PATH, so the marker shows any run.
    await writeFile(join(dir, "planted"), `#!/bin/sh\n: > "${marker}"\n`, { mode: 0o755 });
    const ran = await exec("planted", [], { timeoutMs: 5_000, cwd: dir, env: { PATH: "." } });
    expect(ran).toEqual({
      code: 127,
      stdout: "",
      stderr: "No folder on PATH is absolute, so aireg runs no program from it.",
    });
    await expect(access(marker)).rejects.toThrow();
  });
});
