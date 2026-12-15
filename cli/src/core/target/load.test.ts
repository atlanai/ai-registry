import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { loadTargetFiles } from "./load.ts";
import { resolveTargets } from "./table.ts";

let env: NodeJS.ProcessEnv;
let dir: string;

test.beforeEach(async ({ tmp }) => {
  env = { HOME: tmp, AIREG_HOME: join(tmp, ".aireg") };
  dir = join(tmp, ".aireg", "targets");
  await mkdir(dir, { recursive: true });
});

const TOOL = {
  id: "tool",
  displayName: "Tool",
  roots: { project: ".tool", user: { default: "~/.tool" } },
  kinds: { skill: { shape: "directory", subdir: "skills" } },
};

const save = (name: string, body: unknown) =>
  writeFile(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));

const problems = () => loadTargetFiles(env).skipped.flatMap((file) => file.problems);

describe("target files", () => {
  test("refuse an id defined in both folders, naming both files", async () => {
    const legacy = join(env.AIREG_HOME as string, "harnesses");
    await mkdir(legacy, { recursive: true });
    await save("tool.json", TOOL);
    await writeFile(join(legacy, "tool.json"), JSON.stringify(TOOL));
    const { files, skipped } = loadTargetFiles(env);
    expect(files).toEqual([]);
    expect(skipped.map((file) => file.problems)).toEqual([
      [`It defines "tool", as ${join(legacy, "tool.json")} does too; keep one of them.`],
      [`It defines "tool", as ${join(dir, "tool.json")} does too; keep one of them.`],
    ]);
    expect(resolveTargets(env).tool).toBeUndefined();
  });

  test.each([
    ["is not JSON", "{ id: tool", /not valid JSON/],
    [
      "sets both `profiles` and `instances`",
      {
        ...TOOL,
        profiles: { root: "~/.tool/a/{profile}" },
        instances: { root: "~/.tool/b/{profile}" },
      },
      /both "profiles" and "instances", its earlier name/,
    ],
    ["has an unknown key", { ...TOOL, colour: "red" }, /unknown key "colour"/],
    [
      "names a codec that is not built in",
      {
        ...TOOL,
        kinds: {
          agent: { shape: "file", subdir: "agents", extension: ".md", codec: { id: "mine" } },
        },
      },
      /codec/,
    ],
    [
      "puts its user root outside your home folder",
      { ...TOOL, roots: { project: ".tool", user: { default: "/etc/tool" } } },
      /roots\/user\/default/,
    ],
    [
      "climbs out of its project root",
      { ...TOOL, roots: { project: "../tool", user: { default: "~/.tool" } } },
      /not a path inside its root/,
    ],
    [
      "climbs out of its root to a config file",
      {
        ...TOOL,
        kinds: {
          skill: {
            shape: "directory",
            subdir: "skills",
            register: [{ file: "../c.yaml", format: "yaml", at: ["d"], append: "{root}" }],
          },
        },
      },
      /not a path inside its root/,
    ],
    [
      "climbs out of a plugin to a manifest",
      {
        ...TOOL,
        kinds: {
          plugin: { shape: "directory", subdir: "plugins", manifest: [{ path: "/etc/p.json" }] },
        },
      },
      /not a path inside its root/,
    ],
    [
      "detects with a shell command",
      { ...TOOL, detect: { binary: ["tool --version || true"] } },
      /never a shell command/,
    ],
    [
      "checks its version with a shell command",
      { ...TOOL, verified: { command: "tool --version", range: ">=1" } },
      /never a shell command/,
    ],
    ["takes a built-in id", { ...TOOL, id: "claude-code" }, /set "overrides": true/],
    [
      "takes another name of a built-in",
      { ...TOOL, id: "claude" },
      /"claude" is another name for the built-in target "claude-code"; name the file claude-code\.json/,
    ],
    [
      "gives itself another name a built-in has",
      { ...TOOL, aliases: ["agents"] },
      /the alias "agents" already names the target "universal"/,
    ],
  ])("are skipped when one %s", async (_, body, problem) => {
    const id = typeof body === "string" ? "tool" : (body as { id: string }).id;
    await save(`${id}.json`, body);
    expect(problems().join("\n")).toMatch(problem);
    expect(resolveTargets(env)["claude-code"]?.origin).toBe("built-in");
  });

  test("are read from your user scope alone, never through a link to elsewhere", async ({
    tmp,
  }) => {
    const project = join(tmp, "project");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "tool.json"), JSON.stringify(TOOL));
    await symlink(join(project, "tool.json"), join(dir, "tool.json"));
    expect(problems()).toEqual(["It links to a file outside your targets folder."]);
    expect(resolveTargets(env).tool).toBeUndefined();
  });
});
