import { describe, expect, test } from "vitest";
import { placementFor } from "./placement.ts";
import { resolveTargets } from "./table.ts";

describe("placementFor", () => {
  const env = { HOME: "/tmp/home" };
  const targetTable = resolveTargets(env);
  const place = (
    kind: "skill" | "agent",
    selected: string[],
    scope: "project" | "user" = "project",
  ) => placementFor(kind, selected, { targetTable, where: { scope, env } });

  test.each([
    [["claude-code"], ["claude-code"]],
    [["codex"], ["universal"]],
    [
      ["claude-code", "codex"],
      ["claude-code", "universal"],
    ],
  ])("writes skills for %j to %j", (selected, targets) => {
    expect(place("skill", selected)).toEqual({ targets, unreadable: [] });
  });

  test("places an agent in each tool's own folder", () => {
    expect(place("agent", ["claude-code", "codex"])).toEqual({
      targets: ["claude-code", "codex"],
      unreadable: [],
    });
  });

  // Hermes Agent drops a skill it finds in both of a project's folders, and reads no `~/.agents`.
  test("gives Hermes Agent a project's shared folder and its own in your user scope", () => {
    expect(place("skill", ["hermes-agent", "codex"]).targets).toEqual(["universal"]);
    expect(place("skill", ["hermes-agent", "codex"], "user").targets).toEqual([
      "hermes-agent",
      "universal",
    ]);
    expect(place("agent", ["hermes-agent"])).toEqual({ targets: [], unreadable: ["hermes-agent"] });
  });

  // Devin reads `.agents` too, but its own folder is the one Devin Desktop documents first.
});
