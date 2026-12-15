import { access, chmod, copyFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect, vi } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { git } from "./exec.ts";

// Node resolves an empty or relative PATH entry against the child's working folder,
// which for a fresh checkout is content the registry wrote.
describe.skipIf(process.platform === "win32")("git", () => {
  test("never runs a git planted in the folder it works in", async ({ tmp }) => {
    // A redirect, which needs nothing on PATH, so the marker shows any run.
    await writeFile(join(tmp, "git"), `#!/bin/sh\n: > "${join(tmp, "git.ran")}"\n`);
    await chmod(join(tmp, "git"), 0o755);
    try {
      vi.stubEnv("PATH", ["", ".", "bin", process.env.PATH ?? ""].join(delimiter));
      await git(["--version"], { cwd: tmp, timeoutMs: 60_000 }).catch(() => undefined);
      vi.stubEnv("PATH", ["", ".", "bin"].join(delimiter));
      await expect(git(["--version"], { cwd: tmp, timeoutMs: 60_000 })).rejects.toMatchObject({
        failure: "invalid",
        message: "No folder on PATH is absolute, so aireg runs no program from it.",
      });
    } finally {
      vi.unstubAllEnvs();
    }
    await expect(access(join(tmp, "git.ran"))).rejects.toThrow();
  });
});

describe.runIf(process.platform === "win32")("git on Windows", () => {
  // Node stands in for a planted git.
  test("never runs a git planted in the folder it works in", async ({ tmp }) => {
    await copyFile(process.execPath, join(tmp, "git.exe"));
    expect(await git(["--version"], { cwd: tmp, timeoutMs: 60_000 })).toMatch(/^git version/);
  });
});
