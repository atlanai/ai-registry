import { describe, expect, test } from "vitest";
import { BUILTIN_TARGETS } from "#targets/index.ts";
import { targetProblems } from "./check.ts";

describe("built-in targets", () => {
  test("resolve every id they name, fill every template, and stay in their roots", () => {
    expect(targetProblems(BUILTIN_TARGETS)).toEqual([]);
  });
});
