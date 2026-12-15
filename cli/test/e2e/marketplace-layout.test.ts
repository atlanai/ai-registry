import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { parse } from "yaml";
import { marketplace, skillsFolder } from "#test/kit/builders/layouts.ts";
import { type Aireg, test as base, fileTest } from "#test/kit/fixtures.ts";
import { lockPath, manifestPath } from "#test/kit/scope.ts";
import { projectTemplate } from "#test/kit/template.ts";

const test = base
  .extend("initialised", { scope: "file" }, ({ fileTmp }) =>
    projectTemplate(join(fileTmp, "initialised"), [["init", "--for", "claude-code"]]),
  )
  .extend("mkt", { scope: "file" }, ({ fileTmp }) => marketplace(join(fileTmp, "mkt")).write());

/** One project for the file, whose tests build on the install before them. */
const trusted = fileTest.extend("mkt", { scope: "file" }, ({ tmp }) =>
  marketplace(join(tmp, "mkt")).write(),
);

const init = async (aireg: Aireg, targets = "claude-code,codex,cursor,universal") =>
  expect((await aireg(["init", "--for", targets])).code).toBe(0);

const read = (path: string) => readFile(path, "utf8");

const locked = async (project: string) =>
  Object.keys(
    (parse(await read(lockPath(project))) as { artifacts: Record<string, unknown> }).artifacts,
  ).sort();

describe("a plugin marketplace", () => {
  test("installs each plugin whole where a target loads plugins, and as parts elsewhere", async ({
    aireg,
    project,
    tmp,
  }) => {
    const root = await marketplace(join(tmp, "mkt")).write();
    await init(aireg);
    const added = await aireg(["add", root, "--all", "--trust", "deploy-kit"]);
    expect(added.code, added.stderr).toBe(0);

    const claude = join(project, ".claude", "skills");
    // Its own manifest, copied; and one written from the marketplace entry for the other.
    expect(
      JSON.parse(await read(join(claude, "docs-kit", ".claude-plugin", "plugin.json"))),
    ).toEqual({
      name: "docs-kit",
      version: "1.0.0",
      description: "Works with documents.",
    });
    expect(
      JSON.parse(await read(join(claude, "deploy-kit", ".claude-plugin", "plugin.json"))),
    ).toMatchObject({
      name: "deploy-kit",
      description: "Ships builds.",
    });
    for (const path of ["skills/pdf/SKILL.md", "commands/summarize.md"]) {
      expect(existsSync(join(claude, "docs-kit", path)), path).toBe(true);
    }
    for (const path of ["hooks/hooks.json", ".mcp.json"]) {
      expect(existsSync(join(claude, "deploy-kit", path)), path).toBe(true);
    }

    const agents = join(project, ".agents", "skills");
    for (const name of ["pdf", "xlsx", "ship"]) {
      expect(existsSync(join(agents, name, "SKILL.md")), name).toBe(true);
    }
    // A command, rendered as a skill a person invokes; the stored copy is untouched.
    expect(await read(join(agents, "docs-kit-summarize", "SKILL.md"))).toBe(
      '---\nname: docs-kit-summarize\ndescription: "Summarize the open file."\ndisable-model-invocation: true\n---\nSummarize $ARGUMENTS.\n',
    );
    expect(await read(join(agents, "docs-kit-summarize", "agents", "openai.yaml"))).toBe(
      "policy:\n  allow_implicit_invocation: false\n",
    );
    expect(await locked(project)).toEqual(["deploy-kit", "docs-kit"]);
    expect(await read(manifestPath(project))).toContain("layout: marketplace");
  });

  test("asks for trust before a plugin that runs things as you, and records it", async ({
    aireg,
    initialised,
    mkt,
    project,
  }) => {
    await initialised(project);
    const refused = await aireg(["add", mkt, "--all"], { input: "" });
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain(
      'Did not install "deploy-kit", which carries hooks and MCP servers that run as you.',
    );
    expect(refused.stderr).toContain("`aireg add acme-tools/deploy-kit --trust deploy-kit`");
    expect(await locked(project)).toEqual(["docs-kit"]);

    // The hint, run as printed.
    const trusted = await aireg(["add", "acme-tools/deploy-kit", "--trust", "deploy-kit"]);
    expect(trusted.code, trusted.stderr).toBe(0);
    expect(await locked(project)).toEqual(["deploy-kit", "docs-kit"]);
    expect(await read(manifestPath(project))).toContain("trust:\n      - deploy-kit");
    expect((await aireg(["install"])).code).toBe(0);
  });

  test("skips what it cannot install, never runs a command, and says why", async ({
    aireg,
    initialised,
    project,
    tmp,
  }) => {
    const marker = join(tmp, "ran");
    const root = await marketplace(join(tmp, "mkt"))
      .json(".claude-plugin/marketplace.json", {
        name: "acme-tools",
        owner: { name: "Acme" },
        plugins: [
          { name: "docs-kit", source: "./plugins/docs-kit", strict: false, skills: ["./extra"] },
          { name: "far", source: { source: "github", repo: "example/far" } },
          { name: "made", source: { source: "command", command: `touch ${marker}` } },
          { name: "pkg", source: { source: "npm", package: "@example/pkg" } },
          { name: "zip", source: { source: "archive", url: "https://example.test/zip.zip" } },
          { name: "deploy-kit", source: "./plugins/deploy-kit" },
        ],
      })
      .write();
    await initialised(project);
    const shown = await aireg(["registry", "show", root]);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stderr).toContain(
      'Skipped "docs-kit": its entry is `strict: false`, but both it and plugins/docs-kit/.claude-plugin/plugin.json name components.',
    );
    expect(shown.stderr).toContain(
      'Skipped "far": aireg fetches its github source only for a marketplace it reads with git.',
    );
    for (const [name, type] of [
      ["made", "command"],
      ["pkg", "npm"],
      ["zip", "archive"],
    ]) {
      expect(shown.stderr).toContain(
        `Skipped "${name}": its ${type} source is not one aireg reads.`,
      );
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("refuses a broken marketplace rather than reading the skills beside it", async ({
    aireg,
    initialised,
    project,
    tmp,
  }) => {
    const root = await skillsFolder(join(tmp, "broken"))
      .file(".claude-plugin/marketplace.json", "{ not json")
      .skill("skills/x")
      .write();
    await initialised(project);
    const added = await aireg(["add", root, "--all"]);
    expect(added.code).toBe(1);
    expect(added.stderr).toContain(".claude-plugin/marketplace.json is not valid JSON.");
  });
});

describe("a whole marketplace installed with its plugin trusted", () => {
  trusted.beforeAll(async ({ aireg, mkt }) => {
    await init(aireg, "claude-code");
    expect((await aireg(["add", mkt, "--all", "--trust", "deploy-kit"])).code).toBe(0);
  });

  trusted(
    "lets a sync take no change to what a plugin runs, trusted or not",
    async ({ aireg, mkt, project }) => {
      const before = await read(lockPath(project));
      await skillsFolder(mkt)
        .json("plugins/deploy-kit/.mcp.json", { mcpServers: { other: { command: "other-mcp" } } })
        .json("plugins/docs-kit/hooks/hooks.json", { hooks: {} })
        .write();
      try {
        const synced = await aireg(["sync"]);
        expect(synced.code).toBe(3);
        const said = `${synced.stdout}${synced.stderr}`;
        expect(said).toContain("its new version adds or changes the hooks and MCP servers it runs");
        expect(said).toContain("it now carries hooks, which no entry trusts");
        expect(await read(lockPath(project))).toBe(before);
      } finally {
        await aireg(["daemon", "stop"]);
      }
    },
  );
});
