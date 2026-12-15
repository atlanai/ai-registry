import { describe, expect, test } from "vitest";
import { formatRef, parseRef, RefParseError, withLocalName } from "./ref.ts";

describe("parseRef", () => {
  test.each([
    ["kit", { registry: "kit" }],
    ["kit/sales", { registry: "kit", namespace: "sales" }],
    ["kit/skill/lint", { registry: "kit", kind: "skill", name: "lint" }],
    [
      "kit/sales/skill/deploy",
      { registry: "kit", namespace: "sales", kind: "skill", name: "deploy" },
    ],
    ["kit/skill/lint@1.2.0", { registry: "kit", kind: "skill", name: "lint", version: "1.2.0" }],
    [
      "kit/sales/skill/deploy@2.0.0",
      { registry: "kit", namespace: "sales", kind: "skill", name: "deploy", version: "2.0.0" },
    ],
    ["kit/sales/deploy", { registry: "kit", namespace: "sales", name: "deploy" }],
    [
      "kit/sales/deploy@2.0.0",
      { registry: "kit", namespace: "sales", name: "deploy", version: "2.0.0" },
    ],
  ])("reads %s", (input, expected) => {
    expect(parseRef(input)).toEqual(expected);
  });

  test("treats `latest` as the absence of a pin, so it never becomes one", () => {
    const ref = parseRef("kit/skill/lint@latest");
    expect(ref.version).toBeUndefined();
    expect(formatRef(ref)).toBe("kit/skill/lint");
  });

  test.each([
    ["kit@1.0.0", /only one artifact can be pinned to a version/],
    ["kit/sales@1.0.0", /only one artifact can be pinned to a version/],
    ["kit/skill/lint@", /no version follows the @/],
    ["kit/skill/lint@1.0.0@2", /at most one @version/],
    ["kit/skill/lint@../etc", /is not a version/],
    ["", /it is empty/],
    ["kit/../lint", /is not valid/],
    ["kit/plugin/deploy", /addressed as its namespace/],
    ["kit/sales/plugin/deploy", /addressed as its namespace/],
    ["a/b/skill/c/d", /too many parts/],
  ])("refuses %j", (input, message) => {
    expect(() => parseRef(input)).toThrow(RefParseError);
    expect(() => parseRef(input)).toThrow(message);
  });
});

describe("withLocalName", () => {
  test("takes a name in the spec's grammar", () => {
    expect(withLocalName(parseRef("kit/skill/lint"), "my-lint").localName).toBe("my-lint");
  });

  // On a case-insensitive disk `Foo` and `foo` are one folder.
  test.each(["Foo", "a:b", "-lint", "con", "..", "a/b", "a\\b", ""])("refuses %j", (name) => {
    expect(() => withLocalName(parseRef("kit/skill/lint"), name)).toThrow(
      `${JSON.stringify(name.trim())} cannot be a local name.`,
    );
  });
});
