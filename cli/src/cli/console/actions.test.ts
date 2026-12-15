import { describe, expect, test } from "vitest";
import { builtin } from "#cli/commands/index.ts";
import { parse, takeGlobals } from "#cli/options/parse.ts";
import * as actions from "#core/child/commands.ts";

describe("console actions", () => {
  test("passes a name spelled like an option as data", () => {
    for (const [built, words] of [
      [actions.publish(["-g"], undefined, "project"), ["-g"]],
      [actions.pullLatest("-g", "project"), ["-g"]],
      [actions.runJob("-g"), ["start", "-g"]],
      [actions.setJobEnabled("-g", false), ["disable", "-g"]],
      [actions.retryRun("-g"), ["retry", "-g"]],
    ] as const) {
      const [command = "", ...rest] = built.argv;
      const { positionals, common } = parse<Record<string, unknown>>(
        takeGlobals(rest, builtin(command)).argv,
        builtin(command),
      );
      expect(positionals, built.display).toEqual(words);
      expect(common.scope, built.display).toBeUndefined();
    }
  });
});
