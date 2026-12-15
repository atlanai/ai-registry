import { access, chmod, copyFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect, vi } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { git } from "./exec.ts";

const unix = describe.skipIf(process.platform === "win32");

unix("git", () => {
  // Node resolves an empty or relative PATH entry against the child's working folder,
  // which for a fresh checkout is content the registry wrote.
  test("never runs a git planted in the folder it works in", async ({ tmp }) => {
    await writeFile(join(tmp, "git"), `#!/bin/sh\ntouch "${join(tmp, "git.ran")}"\n`);
    await chmod(join(tmp, "git"), 0o755);
    vi.stubEnv("PATH", ["", ".", "bin", process.env.PATH ?? ""].join(delimiter));
    try {
      await git(["--version"], { cwd: tmp, timeoutMs: 60_000 }).catch(() => undefined);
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
