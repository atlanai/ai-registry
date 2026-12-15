import { describe, expect, test } from "vitest";
import { parseRef, RefParseError, withLocalName } from "./ref.ts";

describe("parseRef", () => {
  test.each([
    ["kit/skill/lint@../etc", /is not a version/],
    ["kit/../lint", /is not valid/],
  ])("refuses %j", (input, message) => {
    expect(() => parseRef(input)).toThrow(RefParseError);
    expect(() => parseRef(input)).toThrow(message);
  });
});

describe("withLocalName", () => {
  // On a case-insensitive disk `Foo` and `foo` are one folder.
  test.each(["Foo", "..", "a/b"])("refuses %j", (name) => {
    expect(() => withLocalName(parseRef("kit/skill/lint"), name)).toThrow(
      `${JSON.stringify(name.trim())} cannot be a local name.`,
    );
  });
});
