import { join } from "node:path";
import { describe, expect } from "vitest";
import { ErrorCode } from "#core/errors.ts";
import { test } from "#test/kit/fixtures.ts";
import { expand, placementPattern, templateVars } from "./template.ts";

describe("expand", () => {
  test("fills every variable, and refuses one nothing fills", () => {
    expect(templateVars("plugins/{source}/{name}")).toEqual(["source", "name"]);
    expect(expand("{name}@{source}", { name: "lint", source: "kit" })).toBe("lint@kit");
    expect(() => expand("{name}/{nope}", { name: "lint" })).toThrow(
      expect.objectContaining({ code: ErrorCode.Invalid }),
    );
  });
});

describe("placementPattern", () => {
  test("refuses a path that gives one variable two values", () => {
    const twice = placementPattern("{name}/{name}.md");
    expect(twice.match(join("/r", "lint", "lint.md"))?.vars).toEqual({ name: "lint" });
    expect(twice.match(join("/r", "lint", "fmt.md"))).toBeUndefined();
  });
});
