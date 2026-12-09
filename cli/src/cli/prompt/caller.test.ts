import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { CallerCheck } from "#core/target/contract.ts";
import { CALLER_SIGNALS } from "#core/target/detect.ts";
import { BUILTIN_TARGETS } from "#targets/index.ts";
import { blocker, CHECKS, callingAgent, checkedVariable, explain, SIGNALS } from "./caller.ts";

const DOCS = readFileSync(
  new URL("../../../../docs/reference/environment.md", import.meta.url),
  "utf8",
);

const CALLERS = BUILTIN_TARGETS.flatMap((target) =>
  target.detect === "never" || target.detect?.caller === undefined
    ? []
    : [[target.id, target.detect.caller] as const],
);

/** An environment, and the files that exist, that satisfy one check alone. */
function triggering(check: CallerCheck): [NodeJS.ProcessEnv, (path: string) => boolean] {
  if (typeof check === "string") return [{ [check]: "1" }, () => false];
  if ("env" in check) return [{ [check.env]: check.equals }, () => false];
  return [{}, (path) => path === check.path];
}

const human = { json: false, yes: false, isTTY: true, env: {} as NodeJS.ProcessEnv };

describe("callingAgent", () => {
  test("finds nothing when a person is at the keyboard", () => {
    expect(callingAgent({})).toBeUndefined();
  });

  test("reads the cross-vendor variable first", () => {
    expect(callingAgent({ AI_AGENT: "something-new", CLAUDECODE: "1" })).toBe("something-new");
  });

  test("recognizes the signals the agents actually set", () => {
    expect(callingAgent({ CLAUDECODE: "1" })).toBe("claude-code");
    expect(callingAgent({ CURSOR_AGENT: "1" })).toBe("cursor");
    expect(callingAgent({ CODEX_THREAD_ID: "abc" })).toBe("codex");
    expect(callingAgent({ COPILOT_CLI: "1" })).toBe("github-copilot");
    expect(callingAgent({ REPL_ID: "abc" })).toBe("replit");
    expect(callingAgent({ CURSOR_EXTENSION_HOST_ROLE: "agent-exec" })).toBe("cursor");
    expect(callingAgent({ OPENCODE_CLIENT: "cli" })).toBe("opencode");
    expect(callingAgent({}, (path) => path === "/opt/.devin")).toBe("devin");
  });

  test("reads an agent's own value before a variable another agent left set", () => {
    expect(callingAgent({ CLAUDECODE: "1", AGENT: "amp" })).toBe("amp");
    expect(callingAgent({ CURSOR_EXTENSION_HOST_ROLE: "user" })).toBeUndefined();
  });

  test("takes no variable the agent does not set", () => {
    expect(callingAgent({ CLAUDE_CODE: "1" })).toBeUndefined();
    expect(callingAgent({ CURSOR_TRACE_ID: "abc" })).toBeUndefined();
  });

  test("takes no setting a person exports for an agent as a sign of it", () => {
    expect(callingAgent({ COPILOT_MODEL: "auto", COPILOT_ALLOW_ALL: "true" })).toBeUndefined();
  });

  test.each(CALLERS)("takes %s's variables from its target definition alone", (agent, env) => {
    expect(CALLER_SIGNALS).toContainEqual({ agent, checks: env });
    expect(SIGNALS.filter((signal) => signal.agent === agent)).toHaveLength(1);
    for (const check of env) expect(callingAgent(...triggering(check))).toBe(agent);
  });

  test("ignores a variable that is set but empty", () => {
    expect(callingAgent({ CLAUDECODE: "  " })).toBeUndefined();
  });
});

describe("blocker", () => {
  test("allows prompting for a person on a terminal", () => {
    expect(blocker(human)).toBeUndefined();
  });

  test("puts an explicit flag ahead of the environment", () => {
    expect(blocker({ ...human, json: true, isTTY: false })).toEqual({ kind: "json" });
    expect(blocker({ ...human, yes: true })).toEqual({ kind: "yes" });
  });

  test("blames a missing terminal on the terminal, not on CI", () => {
    expect(blocker({ ...human, isTTY: false, env: { CI: "true" } })).toEqual({ kind: "tty" });
  });

  test("refuses to prompt an agent that cannot answer", () => {
    expect(blocker({ ...human, env: { CLAUDECODE: "1" } })).toEqual({
      kind: "agent",
      agent: "claude-code",
    });
  });

  test("refuses to prompt in CI", () => {
    expect(blocker({ ...human, env: { CI: "true" } })).toEqual({ kind: "ci" });
  });
});

describe("explain", () => {
  test("names the agent so the line reads as a sentence", () => {
    expect(explain({ kind: "agent", agent: "codex" })).toBe("it is running inside codex");
  });
});

describe("the environment reference", () => {
  test.each(["AI_AGENT", "CI", ...CHECKS.flatMap(({ check }) => checkedVariable(check) ?? [])])(
    "documents %s",
    (name) => {
      expect(DOCS).toContain(`\`${name}\``);
    },
  );
});
