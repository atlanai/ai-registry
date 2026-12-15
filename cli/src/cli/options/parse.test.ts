import { describe, expect, test } from "vitest";
import { AiregError, ErrorCode } from "#core/errors.ts";
import { AS } from "./flags.ts";
import { type Accepts, parse } from "./parse.ts";

function refusal(argv: string[], accepts: Accepts): AiregError {
  try {
    parse(argv, accepts);
  } catch (error) {
    if (error instanceof AiregError) return error;
    throw error;
  }
  throw new Error(`parse accepted ${argv.join(" ")}`);
}

describe("parse, for --as", () => {
  const ADD: Accepts = { name: "registry", actions: [{ name: "add", options: [AS] }] };

  test("refuses an alias outside the name grammar, echoing it escaped", () => {
    for (const alias of ["", "../evil", "Evil Name", "a/b", "x-", "a".repeat(65)]) {
      const error = refusal(["add", "x", "--as", alias], ADD);
      expect(error.code, alias).toBe(ErrorCode.Usage);
      expect(error.message, alias).toMatch(/^--as takes a name such as acme, not /);
    }
    expect(refusal(["add", "x", "--as", "a\u202Eb"], ADD).message).toContain('"a\\u202Eb"');
  });
});

describe("parse, for an option's values", () => {
  const LOGS: Accepts = {
    name: "logs",
    options: [
      { flag: "--level", value: "<level>", choices: ["info", "warn"], describe: "" },
      { flag: "--tail", value: "<count>", integer: { min: 1, max: 9 }, describe: "" },
    ],
  };

  test.each([
    [["--level", "loud"], '--level takes info or warn, not "loud".'],
    [["--tail", "0"], '--tail takes a whole number from 1 to 9, not "0".'],
    [["--tail", "2.5"], '--tail takes a whole number from 1 to 9, not "2.5".'],
  ])("refuses %j as a usage error that says what it takes", (argv, message) => {
    const error = refusal(argv, LOGS);
    expect(error.message).toBe(message);
    expect(error.code).toBe(ErrorCode.Usage);
  });
});
