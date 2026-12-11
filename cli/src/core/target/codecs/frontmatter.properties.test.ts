import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { stringify } from "yaml";
import type { Codec } from "#core/target/contract.ts";
import { readTable } from "#core/target/register/toml.ts";
import { applyCodec } from "./index.ts";

const RUNS = { numRuns: 200 };

const CODECS: readonly Codec[] = [
  { id: "frontmatter-toml", fields: ["name", "description"], body: "developer_instructions" },
  { id: "frontmatter-strict", keep: ["name", "description"] },
  { id: "frontmatter-set", set: { mode: "subagent", tools: "*" } },
];

/** An agent file as anyone might write one: a fence, then whatever, then a body. */
const untrusted = fc.oneof(
  fc.string({ unit: "binary", maxLength: 200 }),
  fc
    .tuple(
      fc.string({ unit: "binary", maxLength: 120 }),
      fc.string({ unit: "binary", maxLength: 40 }),
    )
    .map(([yaml, body]) => `---\n${yaml}\n---\n${body}`),
);

const text = fc.string({ unit: "binary", maxLength: 60 }).filter((value) => value.trim() !== "");

describe("the front matter codecs, given untrusted text", () => {
  test("return a text or a problem, and never throw", () => {
    fc.assert(
      fc.property(untrusted, fc.constantFrom(...CODECS), (source, codec) => {
        const out = applyCodec(codec, source);
        expect("text" in out || "problem" in out).toBe(true);
      }),
      RUNS,
    );
  });

  test("frontmatter-toml writes fields that read back as the front matter gave them", () => {
    const codec = CODECS[0] as Codec;
    fc.assert(
      fc.property(text, text, text, (name, description, body) => {
        const source = `---\n${stringify({ name, description })}---\n${body}`;
        const out = applyCodec(codec, source);
        expect(out).toHaveProperty("text");
        const toml = "text" in out ? out.text : "";
        expect(readTable(toml, [])).toEqual({ name, description, developer_instructions: null });
      }),
      RUNS,
    );
  });
});
