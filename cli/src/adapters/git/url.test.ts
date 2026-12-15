import { describe, expect, test } from "vitest";
import { parseSource, SourceParseError } from "./url.ts";

describe("parseSource", () => {
  test.each([
    ["github.com/acme/kit", { kind: "git", location: "https://github.com/acme/kit.git" }],
    ["github.com/acme/kit@v2.1.0", { location: "https://github.com/acme/kit.git", ref: "v2.1.0" }],
    ["https://github.com/acme/kit@main", { ref: "main" }],
    ["git@github.com:acme/kit.git", { location: "git@github.com:acme/kit.git", ref: undefined }],
    ["git@github.com:acme/kit.git@v1", { ref: "v1" }],
    ["org-123@github.com:acme/kit.git", { location: "org-123@github.com:acme/kit.git" }],
    [
      "ssh://git@example.com:2222/acme/kit@v1",
      { location: "ssh://git@example.com:2222/acme/kit.git", ref: "v1", host: "example.com" },
    ],
    ["/abs/kit", { kind: "path" }],
    ["file:///abs/kit", { kind: "git" }],
  ])("reads %j", (source, parsed) => {
    expect(parseSource(source, "/work")).toMatchObject(parsed);
  });

  test.each([
    ["ext::sh -c whoami", {}],
    ["./kit@v1", {}],
    ["acme/kit", { hint: "Name the host too, such as github.com/owner/repo." }],
    ["acme/kit#v1", { hint: "Name a branch or tag with `@ref`, not `#ref`." }],
  ])("refuses %j", (source, error) => {
    expect(() => parseSource(source, "/work")).toThrow(SourceParseError);
    expect(() => parseSource(source, "/work")).toThrow(expect.objectContaining(error));
  });
});
