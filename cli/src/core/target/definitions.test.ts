import { describe, expect, test } from "vitest";
import { BUILTIN_TARGETS } from "#targets/index.ts";
import { targetProblems } from "./check.ts";
import type { TargetDefinition } from "./contract.ts";

describe("built-in targets", () => {
  test("resolve every id they name, fill every template, and stay in their roots", () => {
    expect(targetProblems(BUILTIN_TARGETS)).toEqual([]);
  });
});

function target(overrides: Partial<TargetDefinition> = {}): TargetDefinition {
  return {
    id: "tool",
    displayName: "Tool",
    roots: { project: ".tool", user: { default: "~/.tool" } },
    kinds: { skill: { shape: "directory", subdir: "skills" } },
    ...overrides,
  };
}

describe("targetProblems", () => {
  test.each([
    [
      "a user root outside home",
      [target({ roots: { project: ".tool", user: { default: "/opt/tool" } } })],
      /not under ~/,
    ],
    [
      "a key's file outside the artifact's folder, or in a format aireg does not write",
      [
        target({
          kinds: {
            skill: {
              shape: "directory",
              subdir: "skills",
              keys: { a: { path: "../a.yaml", body: {} }, b: { path: "b.toml", body: {} } },
            },
          },
        }),
      ],
      /inside its root[\s\S]*not a \.json or \.yaml file/,
    ],
  ])("reports %s", (_, definitions, problem) => {
    expect(targetProblems(definitions).join("\n")).toMatch(problem);
  });
});

describe("a config entry mapping", () => {
  const config = {
    shape: "config" as const,
    file: ".mcp.json",
    format: "json" as const,
    at: ["mcpServers", "{name}"],
    codec: { id: "mcp-json" as const, secret: { prefix: "${", suffix: "}" } },
    transports: ["stdio" as const],
  };

  test.each([
    [
      "a file outside its root",
      { mcp_server: { ...config, file: "../x.json" } },
      /not a path inside/,
    ],
  ])("refuses %s", (_, kinds, problem) => {
    const problems = targetProblems([target({ kinds: kinds as TargetDefinition["kinds"] })]);
    expect(problems.join("\n")).toMatch(problem);
  });
});
