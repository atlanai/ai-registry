import { existsSync } from "node:fs";
import { isCI, present } from "#core/env.ts";
import type { CallerCheck } from "#core/target/contract.ts";
import { CALLER_SIGNALS } from "#core/target/detect.ts";

/** Agents that run aireg without being a target; a target declares its checks itself. */
const OTHER_SIGNALS: readonly { agent: string; checks: readonly CallerCheck[] }[] = [
  // Amp also sets CLAUDECODE, so its own value must be read first.
  { agent: "amp", checks: [{ env: "AGENT", equals: "amp" }] },
  { agent: "antigravity", checks: ["ANTIGRAVITY_AGENT"] },
  { agent: "augment", checks: ["AUGMENT_AGENT"] },
  { agent: "replit", checks: ["REPL_ID"] },
];

export const SIGNALS = [...CALLER_SIGNALS, ...OTHER_SIGNALS];

/** Every check in the order it is tried: an exact value or a marker file before a bare variable. */
export const CHECKS: readonly { agent: string; check: CallerCheck }[] = SIGNALS.flatMap((signal) =>
  signal.checks.map((check) => ({ agent: signal.agent, check })),
).sort((a, b) => Number(typeof a.check === "string") - Number(typeof b.check === "string"));

/** Every agent name a signal can report, in signal order. */
export const KNOWN_AGENTS = [...new Set(SIGNALS.map((signal) => signal.agent))];

/** What may follow a known name in `AI_AGENT`, such as the `_` of `claude-code_2.1.0_agent`. */
export const DECLARED_SEPARATORS: readonly string[] = ["_", "/", "@", " ", "-"];

/** The known agent an `AI_AGENT` value names; the value is free text, often an ID plus a version. */
export function declaredAgent(value: string | undefined): string | undefined {
  const declared = value?.trim().toLowerCase() ?? "";
  return KNOWN_AGENTS.find(
    (id) =>
      declared === id ||
      (declared.startsWith(id) && DECLARED_SEPARATORS.includes(declared.charAt(id.length))),
  );
}

/** The variable a check reads, if it reads one. */
export function checkedVariable(check: CallerCheck): string | undefined {
  if (typeof check === "string") return check;
  return "env" in check ? check.env : undefined;
}

function holds(
  check: CallerCheck,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): boolean {
  if (typeof check === "string") return present(check, env);
  if ("env" in check) return env[check.env]?.trim() === check.equals;
  return exists(check.path);
}

export function callingAgent(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  // Prefer the cross-vendor declaration over inferred vendor signals.
  const declared = env.AI_AGENT?.trim();
  if (declared !== undefined && declared !== "") return declared;
  return CHECKS.find(({ check }) => holds(check, env, exists))?.agent;
}

export type Blocker =
  | { kind: "json" }
  | { kind: "yes" }
  | { kind: "tty" }
  | { kind: "ci" }
  | { kind: "agent"; agent: string };

export interface InteractiveInput {
  json: boolean;
  yes: boolean;
  isTTY: boolean;
  env?: NodeJS.ProcessEnv;
}

/** Explicit output and confirmation flags take precedence over environment signals. */
export function blocker(input: InteractiveInput): Blocker | undefined {
  const env = input.env ?? process.env;
  if (input.json) return { kind: "json" };
  if (input.yes) return { kind: "yes" };
  if (!input.isTTY) return { kind: "tty" };
  const agent = callingAgent(env);
  if (agent !== undefined) return { kind: "agent", agent };
  if (isCI(env)) return { kind: "ci" };
  return undefined;
}

export function explain(reason: Blocker): string {
  switch (reason.kind) {
    case "json":
      return "--json was passed";
    case "yes":
      return "--yes was passed";
    case "tty":
      return "input is not a terminal";
    case "ci":
      return "CI is set";
    case "agent":
      return `it is running inside ${reason.agent}`;
  }
}
