import { describe, expect, test } from "vitest";
import type { Codec } from "#core/target/contract.ts";
import { applyCodec } from "./index.ts";

const AGENT = [
  "---",
  "# reviewed weekly",
  "name: reviewer",
  "description: Reviews code.",
  "tools: Read, Grep",
  "color: cyan",
  "---",
  "Review the diff.",
  "",
].join("\n");

describe("frontmatter-strict", () => {
  test("refuses to drop a key that limits the agent, rather than widen what it may do", () => {
    const codec: Codec = { id: "frontmatter-strict", keep: ["name", "description"] };
    expect(applyCodec(codec, AGENT)).toEqual({
      problem: "it sets tools, which this target cannot read",
    });
  });
});

describe("frontmatter-set", () => {
  test("refuses to change a restriction the artifact sets", () => {
    const codec: Codec = { id: "frontmatter-set", set: { tools: "*" } };
    expect(applyCodec(codec, AGENT)).toEqual({
      problem: "it sets tools, which this target would change",
    });
  });
});
