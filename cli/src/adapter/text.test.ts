import { describe, expect, test } from "vitest";
import { sanitizeBlock, sanitizeText, withoutCredentials } from "./text.ts";

const ESC = "\u001B";
const BEL = "\u0007";

describe("credentials a user typed into a source URL", () => {
  test.each([
    [`https://user:ghp_${"0".repeat(36)}@github.com/a/b`, "https://<redacted>@github.com/a/b"],
    ["https://token@example.com/x", "https://<redacted>@example.com/x"],
    [
      `${"x".repeat(50)} git+https://t@a.example/x and ssh://u@b/y`,
      `${"x".repeat(50)} git+https://<redacted>@a.example/x and ssh://<redacted>@b/y`,
    ],
    ["https://github.com/a/b", "https://github.com/a/b"],
    ["owner/repo", "owner/repo"],
    ["git@github.com:owner/repo.git", "git@github.com:owner/repo.git"],
  ])("are masked in %j", (input, masked) => {
    expect(withoutCredentials(input)).toBe(masked);
  });
});

describe("text from a registry, shown in a terminal", () => {
  test("loses every escape sequence and bidi control, keeping a person's text", () => {
    const hostile = [
      `${ESC}]0;title${BEL}`,
      `${ESC}]52;c;Zm9v${ESC}\\`,
      "\u009D8;;https://example.invalid\u009C",
      `${ESC}[31m`,
      "\u009B2J",
      `${ESC}P+q${ESC}\\`,
      `${ESC}c`,
    ].join("");
    expect(sanitizeBlock(`a${hostile}b`)).toBe("ab");
    expect(sanitizeText(`a${hostile}b`)).toBe("ab");
    expect(sanitizeBlock("if ‮end⁦ x⁩‬ ‏y؜")).toBe("if end x y");
    for (const cut of [`${ESC}]0;title`, `${ESC}[3`, "\u009D0;t", ESC]) {
      const left = [...sanitizeBlock(`a${cut}b`)].map((char) => char.codePointAt(0) as number);
      expect(left.filter((code) => code < 0x20 || (code >= 0x7f && code <= 0x9f))).toEqual([]);
    }
    const text = "Revue de code — 日本語 👩‍💻 ü";
    expect(sanitizeBlock(text)).toBe(text);
  });
});

test("masks and sanitizes in linear time on input built to make a backtracking pattern stall", () => {
  const started = Date.now();
  const url = `${"a".repeat(200_000)}://${"b".repeat(200_000)}`;
  expect(withoutCredentials(url)).toBe(url);
  for (const cut of [`${ESC}]x`, "\u009Dx", `${ESC}[1`, "\u009B1"])
    sanitizeBlock(cut.repeat(50_000));
  // Backtracking takes seconds on these inputs and a scan milliseconds; the gap absorbs load.
  expect(Date.now() - started).toBeLessThan(1_000);
});
