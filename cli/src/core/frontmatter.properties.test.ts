import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { stringify } from "yaml";
import {
  frontmatter,
  frontmatterParseProblem,
  frontmatterRecord,
  markdownBody,
  splitFrontmatter,
  withMissingName,
  withName,
} from "./frontmatter.ts";

const RUNS = { numRuns: 200 };

/** A file that may or may not open with a fence, and whose block may or may not be YAML. */
const untrusted = fc.oneof(
  fc.string({ unit: "binary", maxLength: 200 }),
  fc
    .tuple(
      fc.constantFrom("", "﻿"),
      fc.constantFrom("---\n", "---\r\n", "--- \n", "---"),
      fc.string({ unit: "binary", maxLength: 120 }),
      fc.constantFrom("\n---\n", "\r\n---\r\n", "\n---", "\n--- x\n", ""),
      fc.string({ unit: "binary", maxLength: 40 }),
    )
    .map((parts) => parts.join("")),
  fc
    .array(
      fc.constantFrom(
        "---\n",
        "name: ",
        "description: ",
        "engines: ",
        "a",
        ": ",
        "- ",
        "[",
        "{",
        "&a ",
        "*a ",
        "!!binary ",
        "|\n",
        '"',
        "'",
        "  ",
        "\n",
        "\r\n",
        "\t",
        "\0",
      ),
      { maxLength: 40 },
    )
    .map((parts) => parts.join("")),
);

const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/);
const field = fc.string({ unit: "binary", maxLength: 60 });

/** A valid document: front matter as YAML writes it, then any body. */
const document = fc
  .record({
    bom: fc.boolean(),
    crlf: fc.boolean(),
    name,
    description: field,
    extra: fc.dictionary(fc.stringMatching(/^x[a-z]{0,6}$/), field, { maxKeys: 3 }),
    body: fc.string({ unit: "binary", maxLength: 80 }),
  })
  .map((parts) => {
    const record = { name: parts.name, description: parts.description, ...parts.extra };
    const yaml = stringify(record);
    const block = `---\n${yaml}---\n`;
    const text = `${parts.bom ? "﻿" : ""}${parts.crlf ? block.replaceAll("\n", "\r\n") : block}`;
    return { record, body: parts.body, text: `${text}${parts.body}` };
  });

describe("front matter, given untrusted text", () => {
  test("throws nothing on any text", () => {
    fc.assert(
      fc.property(untrusted, name, (text, rename) => {
        expect(() => {
          frontmatter(text);
          frontmatterRecord(text);
          frontmatterParseProblem(text);
          splitFrontmatter(text);
          markdownBody(text);
          withName(text, rename);
          withMissingName(text, rename);
        }).not.toThrow();
      }),
      RUNS,
    );
  });

  test("reads back the fields and body of a document it is given", () => {
    fc.assert(
      fc.property(document, ({ record, body, text }) => {
        expect(frontmatterRecord(text)).toEqual(record);
        expect(frontmatter(text)).toEqual({
          name: record.name,
          description: record.description,
          engine: undefined,
        });
        expect(frontmatterParseProblem(text)).toBeUndefined();
        expect(markdownBody(text)).toBe(body);
        expect(splitFrontmatter(text)?.body).toBe(body);
      }),
      RUNS,
    );
  });

  test("renames a document and changes nothing else", () => {
    fc.assert(
      fc.property(document, name, ({ record, body, text }, rename) => {
        const renamed = withName(text, rename);
        expect(frontmatterRecord(renamed)).toEqual({ ...record, name: rename });
        expect(markdownBody(renamed)).toBe(body);
      }),
      RUNS,
    );
  });

  test("adds a missing name, and leaves one that is there", () => {
    fc.assert(
      fc.property(document, name, ({ record, body, text }, added) => {
        expect(withMissingName(text, added)).toBe(text);
        const { name: _, ...rest } = record;
        const nameless = text.replace(/^name: .*\r?\n/m, "");
        const named = withMissingName(nameless, added);
        expect(frontmatterRecord(named)).toEqual({ ...rest, name: added });
        expect(markdownBody(named)).toBe(body);
      }),
      RUNS,
    );
  });
});
