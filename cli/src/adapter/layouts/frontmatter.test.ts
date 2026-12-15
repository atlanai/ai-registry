import { expect, test } from "vitest";
import { readFrontmatter } from "./frontmatter.ts";

test("front matter is never evaluated, whatever YAML tags it holds", () => {
  const read = readFrontmatter("---\nname: !!js/function 'function () {}'\nother: {a: 1}\n---\n");
  expect(read?.data).toEqual({});
});
