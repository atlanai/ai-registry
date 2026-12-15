import { homedir } from "node:os";
import { describe, expect, test } from "vitest";
import { userHome } from "./path.ts";

describe("userHome", () => {
  test("takes HOME, then USERPROFILE, then what the OS reports", () => {
    expect(userHome({ HOME: "/home/u", USERPROFILE: "C:\\Users\\u" })).toBe("/home/u");
    expect(userHome({ HOME: " ", USERPROFILE: "C:\\Users\\u" })).toBe("C:\\Users\\u");
    expect(userHome({})).toBe(homedir());
  });
});
