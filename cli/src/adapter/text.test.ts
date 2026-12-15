import { describe, expect, test } from "vitest";
import { sanitizeBlock, sanitizeText, withoutCredentials } from "./text.ts";

describe("withoutCredentials", () => {
  test("strips userinfo from a source URL, and leaves an scp-style remote alone", () => {
    const token = `ghp_${"0".repeat(36)}`;
    expect(withoutCredentials(`https://user:${token}@github.com/a/b`)).toBe(
      "https://<redacted>@github.com/a/b",
    );
    expect(withoutCredentials("https://token@example.com/x")).toBe(
      "https://<redacted>@example.com/x",
    );
    expect(withoutCredentials("git@github.com:owner/repo.git")).toBe(
      "git@github.com:owner/repo.git",
    );
  });
});

describe("text from a registry, shown in a terminal", () => {
  const ESC = "\u001B";
  const BEL = "\u0007";

  test("loses every escape sequence, in its 7-bit and 8-bit forms", () => {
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
  });

  test("drops the bidi controls that make text read in another order (Trojan Source)", () => {
    const reordered = "if ‮end⁦ x⁩‬ ‏y؜";
    expect(sanitizeBlock(reordered)).toBe("if end x y");
    expect(sanitizeText(reordered)).toBe("if end x y");
  });
});
