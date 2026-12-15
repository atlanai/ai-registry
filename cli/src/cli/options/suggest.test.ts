import { describe, expect, test } from "vitest";
import { closest } from "./suggest.ts";

const COMMANDS = ["init", "add", "remove", "install", "i", "status", "list"];

describe("closest", () => {
  test("suggests nothing for a short or distant word", () => {
    expect(closest("x", ["i"])).toBeUndefined();
    expect(closest("frobnicate", COMMANDS)).toBeUndefined();
  });
});
