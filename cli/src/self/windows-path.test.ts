import { describe, expect, test } from "vitest";
import { withEntry, withoutEntry } from "./windows-path.ts";

const env = { USERPROFILE: "C:\\Users\\ada" };
const bin = "C:\\Users\\ada\\.aireg\\bin";

describe("withEntry", () => {
  test("puts the folder first, once", () => {
    expect(withEntry("C:\\tools;%USERPROFILE%\\bin", bin, env)).toBe(
      `${bin};C:\\tools;%USERPROFILE%\\bin`,
    );
    expect(withEntry("", bin, env)).toBe(bin);
  });
});

describe("withoutEntry", () => {
  test("takes out every spelling of the folder and keeps the rest as written", () => {
    expect(withoutEntry(`C:\\tools;${bin};%USERPROFILE%\\.aireg\\bin;%PATHEXT%`, bin, env)).toBe(
      "C:\\tools;%PATHEXT%",
    );
  });
});
