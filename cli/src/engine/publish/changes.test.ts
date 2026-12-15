import { describe, expect, test } from "vitest";
import { changeLines, changesFrom } from "./changes.ts";

const file = (path: string, digest = `sha256:${path}`) => ({ path, digest });
describe("changeLines", () => {
  test("prints a path the registry gives safely", () => {
    const changes = changesFrom({ files: [file("evil\u001b[2J.md")] }, { files: [] });
    expect(changeLines(changes)).toEqual(["    removed  evil.md"]);
  });
});
