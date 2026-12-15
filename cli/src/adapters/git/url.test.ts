import { expect, test } from "vitest";
import { parseSource, SourceParseError } from "./url.ts";

test("rejects an ext:: source, which runs an arbitrary command", () => {
  expect(() => parseSource("ext::sh -c whoami")).toThrow(SourceParseError);
});
