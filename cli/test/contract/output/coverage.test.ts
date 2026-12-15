import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { OUTPUT_SCHEMAS } from "./kit.ts";

test("every published --json schema has a contract test that runs the command", () => {
  const tests = readdirSync(import.meta.dirname)
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => readFileSync(join(import.meta.dirname, name), "utf8"))
    .join("\n");
  const missing = readdirSync(OUTPUT_SCHEMAS)
    .map((name) => name.replace(/\.json$/, ""))
    .filter((command) => !tests.includes(`outputContract("${command}")`));
  expect(missing).toEqual([]);
});
