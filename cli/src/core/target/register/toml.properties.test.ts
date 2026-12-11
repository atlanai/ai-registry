import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { AiregError } from "#core/errors.ts";
import { dropTable, readTable, setKeys, type TomlValue, unsetKeys } from "./toml.ts";

const RUNS = { numRuns: 200 };

/** Runs an edit, and fails on any error but aireg's own. */
function edited<T>(edit: () => T): T | undefined {
  try {
    return edit();
  } catch (error) {
    if (error instanceof AiregError) return undefined;
    throw error;
  }
}

/** Text a person, or another tool, might leave in config.toml: TOML's tokens in any order. */
const tomlish = fc.oneof(
  fc.string({ unit: "binary", maxLength: 200 }),
  fc
    .array(
      fc.oneof(
        fc.constantFrom(
          "[",
          "]",
          "[[",
          "]]",
          "{",
          "}",
          '"',
          "'",
          '"""',
          "'''",
          "\\",
          "=",
          ".",
          ",",
          "#",
          " ",
          "\n",
          "\r\n",
          "\0",
          "a",
          "b",
          "1",
          "true",
          "x = 1",
          "[a]",
          "[a.b]",
          '"a"',
        ),
        fc.string({ maxLength: 4 }),
      ),
      { maxLength: 40 },
    )
    .map((parts) => parts.join("")),
);
const tablePath = fc.array(fc.constantFrom("a", "b", '"a"', "x"), { maxLength: 3 });

/** Any key, bare or one that has to be quoted. */
const key = fc.oneof(
  fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/),
  fc.string({ unit: "binary", minLength: 1, maxLength: 8 }),
);
const scalar = fc.oneof(
  fc.string({ unit: "binary", maxLength: 24 }),
  fc.integer({ min: -1_000_000, max: 1_000_000 }),
  fc.boolean(),
);
const value: fc.Arbitrary<TomlValue> = fc.oneof(scalar, fc.array(scalar, { maxLength: 4 }));
const values = fc.dictionary(key, value, { minKeys: 1, maxKeys: 4 });

/** A table aireg writes, under a first key of its own so it never overlaps another's. */
const table = (first: fc.Arbitrary<string>) =>
  fc.record({ at: fc.tuple(first, fc.array(key, { maxLength: 2 })), values });

/** A config of other tables, comments and root keys, ending with a key rather than a blank. */
const config = fc
  .record({
    root: fc.dictionary(fc.stringMatching(/^r[a-z0-9]{0,4}$/), fc.integer(), { maxKeys: 3 }),
    comment: fc.string({ maxLength: 20 }).map((text) => `# ${text.replace(/[\r\n]/g, " ")}`),
    tables: fc.uniqueArray(table(fc.stringMatching(/^t[a-z0-9]{0,4}$/)), {
      maxLength: 3,
      selector: (entry) => entry.at[0],
    }),
  })
  .map(({ root, comment, tables }) => {
    const keys = Object.entries(root).map(([name, number]) => `${name} = ${number}\n`);
    let text = `${comment}\n${keys.join("")}last = 1\n`;
    const paths: string[][] = [];
    for (const { at, values: set } of tables) {
      const path = [at[0], ...at[1]];
      text = setKeys(text, path, set);
      paths.push(path);
    }
    return { text, paths };
  });

describe("the TOML editor, given untrusted text", () => {
  test("throws nothing but aireg's error on any text", () => {
    fc.assert(
      fc.property(tomlish, tablePath, (text, at) => {
        const path = at.map((part) => part.replaceAll('"', ""));
        const into = path.length === 0 ? ["a"] : path;
        expect(() => edited(() => readTable(text, path))).not.toThrow();
        expect(() => edited(() => setKeys(text, into, { k: "v", n: [1, true] }))).not.toThrow();
        expect(() => edited(() => unsetKeys(text, path, ["x", "k"]))).not.toThrow();
        expect(() => edited(() => dropTable(text, path))).not.toThrow();
      }),
      RUNS,
    );
  });

  test("reads back every value it sets", () => {
    fc.assert(
      fc.property(config, table(fc.stringMatching(/^p[a-z0-9]{0,4}$/)), (doc, target) => {
        const at = [target.at[0], ...target.at[1]];
        const next = setKeys(doc.text, at, target.values);
        expect(readTable(next, at)).toEqual(target.values);
      }),
      RUNS,
    );
  });

  test("leaves every other table, root key and comment as it was", () => {
    fc.assert(
      fc.property(config, table(fc.stringMatching(/^p[a-z0-9]{0,4}$/)), (doc, target) => {
        const at = [target.at[0], ...target.at[1]];
        const next = setKeys(doc.text, at, target.values);
        expect(next.startsWith(doc.text)).toBe(true);
        expect(readTable(next, [])).toEqual(readTable(doc.text, []));
        for (const path of doc.paths)
          expect(readTable(next, path)).toEqual(readTable(doc.text, path));
        expect(dropTable(next, at)).toBe(doc.text);
      }),
      RUNS,
    );
  });

  test("rewrites a table in place, keeping the keys it was not given, and settles", () => {
    fc.assert(
      fc.property(
        config,
        table(fc.stringMatching(/^p[a-z0-9]{0,4}$/)),
        values,
        (doc, target, later) => {
          const at = [target.at[0], ...target.at[1]];
          const first = setKeys(doc.text, at, target.values);
          const second = setKeys(first, at, later);
          expect(readTable(second, at)).toEqual({ ...target.values, ...later });
          expect(setKeys(second, at, later)).toBe(second);
          for (const path of doc.paths)
            expect(readTable(second, path)).toEqual(readTable(doc.text, path));
          const unset = unsetKeys(second, at, Object.keys(later));
          const kept = Object.fromEntries(
            Object.entries(target.values).filter(([name]) => !Object.hasOwn(later, name)),
          );
          expect(readTable(unset, at)).toEqual(kept);
        },
      ),
      RUNS,
    );
  });
});
