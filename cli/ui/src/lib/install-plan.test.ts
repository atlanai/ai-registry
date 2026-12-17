import { describe, expect, test } from "vitest";
import type { UiPlan } from "../../../src/cli/ui/protocol.ts";
import {
  canInstall,
  dryRunPreview,
  firstInstalledName,
  installCommand,
  installDisabledHint,
  selectedTrust,
  trustDescription,
} from "./install-plan.ts";

function samplePlan(overrides: Partial<UiPlan> = {}): UiPlan {
  return {
    planId: "plan_1",
    source: "/tmp/mkt",
    changes: [],
    trustNeeded: [],
    output: "",
    command: "aireg add -g --yes -- /tmp/mkt",
    ...overrides,
  };
}

describe("install plan helpers", () => {
  test("orders selected trust to match trustNeeded and ignores unknown names", () => {
    const plan = samplePlan({
      trustNeeded: [
        { plugin: "deploy-kit", carries: ["hooks", "MCP servers"] },
        { plugin: "hook-kit", carries: ["hooks"] },
      ],
    });
    expect(selectedTrust(plan, new Set(["hook-kit", "deploy-kit", "other"]))).toEqual([
      "deploy-kit",
      "hook-kit",
    ]);
    expect(selectedTrust(plan, new Set())).toEqual([]);
  });

  test("enables install when ordinary changes exist or at least one plugin is trusted", () => {
    const empty = samplePlan();
    const pluginOnly = samplePlan({
      trustNeeded: [{ plugin: "deploy-kit", carries: ["hooks"] }],
    });
    const mixed = samplePlan({
      changes: [{ name: "docs-kit", kind: "plugin", action: "install", version: "1.0.0" }],
      trustNeeded: [{ plugin: "deploy-kit", carries: ["hooks"] }],
    });

    expect(canInstall(undefined, new Set())).toBe(false);
    expect(installDisabledHint(undefined, new Set())).toBe("Run the dry run first");

    expect(canInstall(empty, new Set())).toBe(false);
    expect(installDisabledHint(empty, new Set())).toBe("Nothing to install");

    expect(canInstall(pluginOnly, new Set())).toBe(false);
    expect(installDisabledHint(pluginOnly, new Set())).toBe("Trust a plugin to install it");

    expect(canInstall(pluginOnly, new Set(["deploy-kit"]))).toBe(true);
    expect(installDisabledHint(pluginOnly, new Set(["deploy-kit"]))).toBeUndefined();

    expect(canInstall(mixed, new Set())).toBe(true);
    expect(installDisabledHint(mixed, new Set())).toBeUndefined();
  });

  test("inserts --trust flags right before --yes -- matching commands.add", () => {
    const base = "aireg add -g --select=deploy-kit --yes -- /tmp/mkt";
    expect(installCommand(base, [])).toBe(base);
    expect(installCommand(base, ["deploy-kit"])).toBe(
      "aireg add -g --select=deploy-kit --trust=deploy-kit --yes -- /tmp/mkt",
    );
    expect(
      installCommand("aireg add --yes -- '/tmp/my --yes -- dir/mkt'", ["deploy-kit", "hook-kit"]),
    ).toBe("aireg add --trust=deploy-kit --trust=hook-kit --yes -- '/tmp/my --yes -- dir/mkt'");
    expect(installCommand("aireg add /tmp/mkt", ["deploy-kit"])).toBe(
      "aireg add /tmp/mkt --trust=deploy-kit",
    );
  });

  test("renders dry-run badge and lines for untrusted, trusted, mixed, and current plans", () => {
    const current = dryRunPreview(samplePlan(), new Set());
    expect(current).toEqual({
      tone: "neutral",
      badge: "Nothing to do",
      text: "Nothing would change; everything is current.",
    });

    const untrustedOutput = [
      'warning: Would not install "deploy-kit", which carries hooks and MCP servers that run as you.',
      "hint: Read what it runs, then run `aireg add /tmp/mkt -s deploy-kit --trust deploy-kit -g`.",
    ].join("\n");
    const pluginOnly = samplePlan({
      trustNeeded: [{ plugin: "deploy-kit", carries: ["hooks", "MCP servers"] }],
      output: untrustedOutput,
    });

    const awaiting = dryRunPreview(pluginOnly, new Set());
    expect(awaiting.tone).toBe("warn");
    expect(awaiting.badge).toBe("Needs trust");
    expect(awaiting.text).toContain("skip     deploy-kit  (needs trust)");
    expect(awaiting.text).toContain('warning: Would not install "deploy-kit"');

    const trusted = dryRunPreview(pluginOnly, new Set(["deploy-kit"]));
    expect(trusted).toEqual({
      tone: "ok",
      badge: "Ready",
      text: "install  deploy-kit  (trusted)",
    });

    const withOtherWarning = samplePlan({
      changes: [{ name: "docs-kit", kind: "plugin", action: "install", version: "1.0.0" }],
      trustNeeded: [
        { plugin: "deploy-kit", carries: ["hooks"] },
        { plugin: "hook-kit", carries: ["hooks"] },
      ],
      output: `warning: Kept existing local copy.\n${untrustedOutput}`,
    });
    const partial = dryRunPreview(withOtherWarning, new Set(["deploy-kit"]));
    expect(partial.tone).toBe("warn");
    expect(partial.badge).toBe("1 untrusted");
    expect(partial.text).toContain("install  docs-kit  v1.0.0");
    expect(partial.text).toContain("install  deploy-kit  (trusted)");
    expect(partial.text).toContain("skip     hook-kit  (needs trust)");
    expect(partial.text).toContain("warning: Kept existing local copy.");
    expect(partial.text).not.toContain('warning: Would not install "deploy-kit"');
  });

  test("picks the first installed name from ordinary changes or falls back to trusted plugins", () => {
    const pluginOnly = samplePlan({
      trustNeeded: [
        { plugin: "deploy-kit", carries: ["hooks"] },
        { plugin: "hook-kit", carries: ["hooks"] },
      ],
    });
    expect(firstInstalledName(undefined, new Set())).toBeUndefined();
    expect(firstInstalledName(pluginOnly, new Set())).toBeUndefined();
    expect(firstInstalledName(pluginOnly, new Set(["hook-kit"]))).toBe("hook-kit");
    expect(firstInstalledName(pluginOnly, new Set(["hook-kit", "deploy-kit"]))).toBe("deploy-kit");

    const mixed = samplePlan({
      changes: [{ name: "docs-kit", kind: "plugin", action: "install", version: "1.0.0" }],
      trustNeeded: [{ plugin: "deploy-kit", carries: ["hooks"] }],
    });
    expect(firstInstalledName(mixed, new Set(["deploy-kit"]))).toBe("docs-kit");
  });

  test("formats plugin trust wording to match the CLI prompt", () => {
    expect(trustDescription(["hooks"])).toBe(
      "carries hooks, which a target that loads it runs as you.",
    );
    expect(trustDescription(["hooks", "MCP servers"])).toBe(
      "carries hooks and MCP servers, which a target that loads it runs as you.",
    );
    expect(trustDescription(["hooks", "MCP servers", "monitors"])).toBe(
      "carries hooks, MCP servers and monitors, which a target that loads it runs as you.",
    );
  });
});
