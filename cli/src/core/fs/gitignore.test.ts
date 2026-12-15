import { describe, expect, test } from "vitest";
import { gitignore } from "./gitignore.ts";

const ignored = (patterns: string[], paths: string[]) => {
  const rules = gitignore(patterns);
  return paths.filter((path) => rules.ignores(path));
};

const PATHS = [
  "AGENT.md",
  "run.log",
  "notes/today.log",
  "workspace/AGENTS.md",
  "workspace/data/cache.json",
  "workspace-data/state.json",
  "deep/workspace-data/state.json",
  "docs/a/b/guide.md",
  "docs/guide.md",
];

describe("gitignore", () => {
  test("matches a folder pattern, and everything below it, only as a folder", () => {
    expect(ignored(["workspace-data/"], PATHS)).toEqual([
      "workspace-data/state.json",
      "deep/workspace-data/state.json",
    ]);
    // A file of that name is no folder.
    expect(ignored(["AGENT.md/"], PATHS)).toEqual([]);
  });

  test("spans folders with **", () => {
    expect(ignored(["docs/**/guide.md"], PATHS)).toEqual(["docs/a/b/guide.md", "docs/guide.md"]);
    expect(ignored(["**/state.json"], PATHS)).toEqual([
      "workspace-data/state.json",
      "deep/workspace-data/state.json",
    ]);
    expect(ignored(["workspace/**"], PATHS)).toEqual([
      "workspace/AGENTS.md",
      "workspace/data/cache.json",
    ]);
  });

  test("re-includes with !, but never below a folder it left out", () => {
    expect(ignored(["*.log", "!run.log"], PATHS)).toEqual(["notes/today.log"]);
    expect(ignored(["workspace/", "!workspace/AGENTS.md"], PATHS)).toEqual([
      "workspace/AGENTS.md",
      "workspace/data/cache.json",
    ]);
  });
});
