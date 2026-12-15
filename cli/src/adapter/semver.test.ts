import { expect, test } from "vitest";
import { compareVersion, gte, parseVersion } from "./semver.ts";

test.each<readonly [string, string[] | undefined]>([
  ["1.2.3", []],
  ["1.0.0-beta.1+build", ["beta", "1"]],
  ["1.0.0-0.0a.alpha-1", ["0", "0a", "alpha-1"]],
  ...[
    "v1.2.3",
    "01.10.0",
    "1.02.0",
    "1.0.00",
    "1.0.0-01",
    "1.0.0-beta..1",
    "^1.2.3",
    "1.2",
    "abc",
  ].map((version) => [version, undefined] as const),
])("reads %j as strict SemVer 2.0.0", (version, prerelease) => {
  expect(parseVersion(version)?.prerelease).toEqual(prerelease);
});

test("orders by major, minor, patch, then prerelease", () => {
  const ordered = ["1.0.0-beta", "1.0.0", "1.2.3", "1.2.4", "1.3.0", "2.0.0"].map(
    (version) => parseVersion(version)!,
  );
  for (let i = 1; i < ordered.length; i++) {
    expect(compareVersion(ordered[i - 1]!, ordered[i]!)).toBe(-1);
    expect(compareVersion(ordered[i]!, ordered[i - 1]!)).toBe(1);
  }
  expect(gte("0.2.0", "0.2.0")).toBe(true);
  expect(gte("0.1.9", "0.2.0")).toBe(false);
});
