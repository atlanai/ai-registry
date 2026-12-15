import { describe, expect, test } from "vitest";
import { isSafePath } from "./paths.ts";

describe("isSafePath", () => {
  test.each(["scripts/run.sh"])("takes %j", (path) => {
    expect(isSafePath(path)).toBe(true);
  });

  test.each(["../a", "/etc/passwd", "a/.git/hooks/pre-commit", "git~1/config"])(
    "refuses %j",
    (path) => {
      expect(isSafePath(path)).toBe(false);
    },
  );
});
