import { expect, test } from "vitest";
import { withEntry, withoutEntry } from "./windows-path.ts";

const env = { USERPROFILE: "C:\\Users\\ada" };
const bin = "C:\\Users\\ada\\.aireg\\bin";

test("adds the folder to the user PATH once, and removes every spelling of it", () => {
  expect(withEntry("C:\\tools;%USERPROFILE%\\bin", bin, env)).toBe(
    `${bin};C:\\tools;%USERPROFILE%\\bin`,
  );
  expect(withEntry("c:\\users\\ADA\\.aireg\\bin;C:\\tools", bin, env)).toBeUndefined();
  expect(withEntry("%userprofile%\\.aireg\\bin", bin, env)).toBeUndefined();
  expect(withoutEntry(`C:\\tools;${bin};%USERPROFILE%\\.aireg\\bin;%PATHEXT%`, bin, env)).toBe(
    "C:\\tools;%PATHEXT%",
  );
  expect(withoutEntry("C:\\tools", bin, env)).toBeUndefined();
});
