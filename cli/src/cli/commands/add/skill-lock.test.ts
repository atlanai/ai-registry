import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { readSkillLock } from "./skill-lock.ts";

async function lockFile(dir: string, document: unknown): Promise<string> {
  const path = join(dir, "skills-lock.json");
  await writeFile(path, typeof document === "string" ? document : JSON.stringify(document));
  return path;
}

describe("readSkillLock", () => {
  test("skips a source type it does not read, and a path that leaves its source", async ({
    tmp,
  }) => {
    const path = await lockFile(tmp, {
      version: 1,
      skills: {
        odd: { source: "x/y", sourceType: "pigeon", skillPath: "odd/SKILL.md" },
        out: { source: "x/y", sourceType: "github", skillPath: "../out/SKILL.md" },
      },
    });
    expect((await readSkillLock(path)).skipped).toEqual([
      `Skipped "odd" in ${path}: its source type, "pigeon", is not one aireg reads.`,
      `Skipped "out" in ${path}: its skillPath is not a path inside its source.`,
    ]);
  });
});
