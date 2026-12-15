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
  test.each([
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
      "detects with a shell command",
      { ...TOOL, detect: { binary: ["tool --version || true"] } },
      /never a shell command/,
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
