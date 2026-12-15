import { describe, expect, test } from "vitest";
import { classify } from "./classify.ts";

const D = (base?: string, local?: string, upstream?: string) => ({ base, local, upstream });

type Row = [string | undefined, string | undefined, string | undefined, string, string];

describe("classify", () => {
  test.each<Row>([
    ["a", "a", "b", "pull", "only the registry moved"],
    ["a", "b", "a", "publish", "only the project moved"],
    ["a", "b", "c", "conflict", "both moved differently"],
    ["a", undefined, "b", "conflict", "a local deletion races an upstream edit"],
    ["a", "b", undefined, "conflict", "an upstream deletion races a local edit"],
  ])("classifies %s/%s/%s as %s when %s", (base, local, upstream, disposition) => {
    expect(classify(D(base, local, upstream)).disposition).toBe(disposition);
  });

  // Guessing a direction with no base silently discards work.
  test("refuses a direction with no base", () => {
    expect(classify(D(undefined, "b", "c")).detail).toMatch(/no digest/);
    expect(classify(D("", "b", "c")).disposition).toBe("unknown");
  });
});
