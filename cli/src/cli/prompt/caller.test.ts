import { describe, expect, test } from "vitest";
import { blocker, callingAgent } from "./caller.ts";

const human = { json: false, yes: false, isTTY: true, env: {} as NodeJS.ProcessEnv };

describe("callingAgent", () => {
  test.each<[string, NodeJS.ProcessEnv, string | undefined]>([
    ["a person at the keyboard", {}, undefined],
    [
      "the cross-vendor variable first",
      { AI_AGENT: "something-new", CLAUDECODE: "1" },
      "something-new",
    ],
    [
      "an agent's own value before one another agent left set",
      { CLAUDECODE: "1", AGENT: "amp" },
      "amp",
    ],
    ["Claude Code's own signal", { CLAUDECODE: "1" }, "claude-code"],
    ["a variable the agent does not set", { CLAUDE_CODE: "1" }, undefined],
    ["a setting a person exports for an agent", { COPILOT_MODEL: "auto" }, undefined],
    ["a variable that is set but empty", { CLAUDECODE: "  " }, undefined],
    [
      "Cursor's role when a person runs the terminal",
      { CURSOR_EXTENSION_HOST_ROLE: "user" },
      undefined,
    ],
  ])("reads %s", (_, env, agent) => {
    expect(callingAgent(env)).toBe(agent);
  });
});

describe("blocker", () => {
  test.each<[string, Partial<typeof human>, ReturnType<typeof blocker>]>([
    ["prompts a person on a terminal", {}, undefined],
    ["puts --json ahead of the environment", { json: true, isTTY: false }, { kind: "json" }],
    ["puts --yes ahead of the environment", { yes: true }, { kind: "yes" }],
    [
      "blames a missing terminal on the terminal, not CI",
      { isTTY: false, env: { CI: "true" } },
      { kind: "tty" },
    ],
    [
      "refuses to prompt an agent that cannot answer",
      { env: { CLAUDECODE: "1" } },
      { kind: "agent", agent: "claude-code" },
    ],
    ["refuses to prompt in CI", { env: { CI: "true" } }, { kind: "ci" }],
  ])("%s", (_, over, expected) => {
    expect(blocker({ ...human, ...over })).toEqual(expected);
  });
});
