import { describe, expect, test } from "vitest";
import { compareVersion, parseVersion } from "./semver.ts";

describe("parseVersion", () => {
  test("refuses what SemVer 2.0.0 does: a v prefix and leading zeros", () => {
    expect(parseVersion("v1.2.3")).toBeUndefined();
    expect(parseVersion("01.10.0")).toBeUndefined();
    expect(parseVersion("1.02.0")).toBeUndefined();
    expect(parseVersion("1.0.00")).toBeUndefined();
    expect(parseVersion("1.0.0-01")).toBeUndefined();
    expect(parseVersion("1.0.0-beta..1")).toBeUndefined();
    expect(parseVersion("1.0.0-0.0a.alpha-1")?.prerelease).toEqual(["0", "0a", "alpha-1"]);
  });
});

describe("compareVersion", () => {
  test("orders by major, minor, patch, then prerelease", () => {
    const a = parseVersion("1.2.3")!;
    expect(compareVersion(a, parseVersion("1.2.4")!)).toBe(-1);
    expect(compareVersion(a, parseVersion("1.3.0")!)).toBe(-1);
    expect(compareVersion(parseVersion("2.0.0")!, a)).toBe(1);
    expect(compareVersion(parseVersion("1.0.0-beta")!, parseVersion("1.0.0")!)).toBe(-1);
    expect(compareVersion(a, a)).toBe(0);
  });
});
