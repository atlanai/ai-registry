import { describe, expect, test } from "vitest";
import { AiregError } from "#core/errors.ts";
import { type Accepts, parse } from "./parse.ts";

const GROUP: Accepts = {
  name: "group",
  actions: [{ name: "list", maxArguments: 0 }],
};

function refusal(argv: string[], accepts: Accepts = GROUP): AiregError {
  try {
    parse(argv, accepts);
  } catch (error) {
    if (error instanceof AiregError) return error;
    throw error;
  }
  throw new Error(`parse accepted ${argv.join(" ")}`);
}

describe("parse, for an action's arguments", () => {
  test("escapes what it echoes", () => {
    expect(refusal(["list", "a\u202Eb"]).message).toContain('"a\\u202Eb"');
  });
});
