import { mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect, test } from "vitest";
import { test as withTmp } from "#test/kit/fixtures.ts";
import { isSafePath, programPath } from "./paths.ts";

describe("isSafePath", () => {
  test.each([
    ...[
      "SKILL.md",
      "scripts/run.sh",
      "references/a.b/c.md",
      ".claude-plugin/plugin.json",
      ".gitignore",
      "git/notes.md",
      "a/.github/workflow.yml",
    ].map((path) => [path, true] as const),
    ...[
      "",
      ".",
      "/etc/passwd",
      "a//b",
      "./a",
      "a/./b",
      "a/",
      "../a",
      "a/../b",
      "a\\b",
      "C:/x",
      "C:x",
      "notes.md:stream",
      "a\u0000b",
      "a\nb",
      ".git/config",
      "a/.git/hooks/pre-commit",
      ".GIT/config",
      ".Git/HEAD",
      ".git./config",
      ".git /config",
      "git~1/config",
      "GIT~1/config",
      ".g\u200cit/config",
      "a/.git",
    ].map((path) => [path, false] as const),
  ])("judges %j safe to write: %s", (path, safe) => {
    expect(isSafePath(path)).toBe(safe);
  });
});

/** Runs `run` as on Windows, where environment names ignore case. */
function asWindows<T>(run: () => T): T {
  const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
}

describe("programPath", () => {
  async function folderWith(dir: string, file: string): Promise<string> {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, file), "");
    return dir;
  }

  withTmp("finds a Windows program on PATH, never in the working folder", async ({ tmp }) => {
    const work = await folderWith(join(tmp, "work"), "tool.exe");
    const bin = await folderWith(join(tmp, "bin"), "tool.exe");
    const env = { Path: [work, bin].join(delimiter) };
    expect(asWindows(() => programPath("tool", env, work))).toBe(join(bin, "tool.exe"));
    expect(asWindows(() => programPath("tool", { Path: work }, work))).toBeUndefined();
  });
});
