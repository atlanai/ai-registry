import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect } from "vitest";
import { parseRef } from "#core/ref.ts";
import { roots } from "#core/store/paths.ts";
import { test } from "#test/kit/fixtures.ts";
import { formatManifest } from "./format.ts";
import { parseManifest } from "./parse.ts";
import { readManifest, writeManifest } from "./repository.ts";

describe("manifest keys", () => {
  test("reads `targets:` as the selection and `registries:` as the sources", () => {
    const manifest = parseManifest(
      [
        "targets: [claude, codex]",
        "registries:",
        "  kit: acme/kit",
        "artifacts:",
        "  - ref: kit/lint",
        "    targets: [claude]",
        "",
      ].join("\n"),
    );
    expect(manifest.targets).toEqual(["claude", "codex"]);
    expect(Object.keys(manifest.registries)).toEqual(["kit"]);
    expect(manifest.artifacts[0]?.targets).toEqual(["claude"]);
  });

  test("reads `harnesses:`, and writes it with the ids aireg 0.1 knew in a new file", () => {
    const manifest = parseManifest(
      [
        "harnesses: [claude]",
        "registries:",
        "  kit: acme/kit",
        "artifacts:",
        "  - ref: kit/lint",
        "    harnesses: [codex]",
        "",
      ].join("\n"),
    );
    expect(manifest.targets).toEqual(["claude"]);
    expect(manifest.artifacts[0]?.targets).toEqual(["codex"]);
    const written = formatManifest({ ...manifest, targets: ["claude-code", "universal"] });
    expect(written).toContain("harnesses:\n  - claude\n  - agents\n");
    expect(written).toContain("    harnesses:\n      - codex\n");
    expect(written).not.toContain("targets");
  });
});

describe("an MCP server's settings", () => {
  const entry = (settings: string) =>
    `registries: { acme: acme/reg }\nartifacts:\n  - ref: acme/engineering/issue-tracker\n${settings}`;

  test("refuses an env entry that is not a variable name", () => {
    expect(() => parseManifest(entry('    env: { ISSUES_TOKEN: "$(id)" }\n'))).toThrow(
      'maps "ISSUES_TOKEN" to something not a variable name',
    );
  });
});

describe("exports and publish", () => {
  const declared = [
    "registries:",
    "  acme: github.com/acme/agent-registry",
    "  public: github.com/acme/public-registry",
    "artifacts:",
    "  - public/platform/skill/sql-style@0.1.2",
    "",
  ].join("\n");
  const read = (rest: string) => parseManifest(`${declared}${rest}`);
  const refused = (rest: string) => () => read(rest);
  const entry = (lines: string) => `exports:\n  - path: .claude/agents/reviewer.md\n${lines}`;

  test("reads what an entry reaches and which files each artifact publishes, and writes it back", () => {
    const text = [
      "exports:",
      "  - path: agents",
      "    kind: agent",
      "    exclude:",
      "      - drafts",
      "    ignore:",
      "      - workspace-data/",
      '      - "*.log"',
      "  - path: agents/helper",
      "    include:",
      "      - workspace/AGENTS.md",
      "      - from: workspace/SOUL.md",
      "        as: identity/SOUL.md",
      "",
    ].join("\n");
    const manifest = read(text);
    expect(manifest.exports).toEqual([
      {
        path: "agents",
        kind: "agent",
        version: undefined,
        dependsOn: [],
        publish: undefined,
        exclude: ["drafts"],
        ignore: ["workspace-data/", "*.log"],
      },
      {
        path: "agents/helper",
        version: undefined,
        dependsOn: [],
        publish: undefined,
        include: [
          { from: "workspace/AGENTS.md", as: "workspace/AGENTS.md" },
          { from: "workspace/SOUL.md", as: "identity/SOUL.md" },
        ],
      },
    ]);
    expect(formatManifest(manifest)).toBe(`${declared}${text}`);
  });

  test("refuses an `include` path outside the artifact, a glob, or two files stored as one", () => {
    expect(refused(entry("    include: [../other.md]\n"))).toThrow(
      '`include` "../other.md" of export ".claude/agents/reviewer.md" leaves the artifact.',
    );
    expect(refused(entry("    include: ['docs/*']\n"))).toThrow(
      '`include` "docs/*" of export ".claude/agents/reviewer.md" is a glob, not a file or folder.',
    );
    expect(refused(entry("    include: [{ from: a.md, as: /b.md }]\n"))).toThrow(
      '`include as` "/b.md" of export ".claude/agents/reviewer.md" is absolute.',
    );
    expect(refused(entry("    include: [{ from: a.md }]\n"))).toThrow(
      'An `include` mapping of export ".claude/agents/reviewer.md" needs both `from` and `as`.',
    );
    expect(refused(entry("    include: [a.md, { from: b.md, as: a.md }]\n"))).toThrow(
      'Export ".claude/agents/reviewer.md" would store two files as a.md.',
    );
    expect(refused(entry("    include: [a.md, a.md]\n"))).toThrow(
      'Export ".claude/agents/reviewer.md" lists a.md twice under `include`.',
    );
  });

  test("refuses a path that is not below the project, written with /", () => {
    expect(refused("exports: [/etc/skills]\n")).toThrow(
      expect.objectContaining({
        message: 'manifest.yml: Export "/etc/skills" is absolute.',
        hint: "Write it relative to the project, such as .claude/skills/review.",
      }),
    );
    expect(refused("exports: ['C:/skills']\n")).toThrow('Export "C:/skills" is absolute.');
    expect(refused("exports: [skills/../../etc]\n")).toThrow(
      'Export "skills/../../etc" leaves the project.',
    );
    for (const glob of ["'{..,skills}/*'", "'skills/{x,..}/*'", "'{..}/*'"]) {
      expect(refused(`exports: [${glob}]\n`)).toThrow("leaves the project.");
    }
    expect(parseManifest("exports: ['skills/{a..b,c}']\n").exports).toHaveLength(1);
    expect(refused("exports: [./skills/lint]\n")).toThrow(
      'Export "./skills/lint" has an empty or . part.',
    );
    expect(refused("exports: [skills//lint]\n")).toThrow("has an empty or . part.");
    expect(refused("exports: ['skills\\\\lint']\n")).toThrow(
      "uses a backslash, where a path uses /.",
    );
  });
});

describe("writeManifest", () => {
  let project: ReturnType<typeof roots>;
  let path: string;
  test.beforeEach(async ({ tmp }) => {
    project = roots("project", tmp);
    path = project.manifest;
  });

  const commented = [
    "# Agent artifacts for this project.",
    "",
    "# AI coding tools to install into.",
    "targets:",
    "  - claude-code # we only use claude",
    "",
    "# Each registry is one source.",
    "registries: {}",
    "  # acme:",
    "  #   source: github.com/acme/agent-kit",
    "",
    "# `acme` for all of it.",
    "artifacts: []",
    "",
  ].join("\n");
  const comments = (text: string) => text.split("\n").filter((line) => line.includes("#"));

  test("keeps the comments in the file through registry add, add and remove", async () => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, commented);

    const declared = await readManifest(path);
    declared.registries.acme = { location: "../acme", adapter: undefined, config: {} };
    await writeManifest(project, declared);
    const added = await readManifest(path);
    added.artifacts.push(parseRef("acme/engineering"), parseRef("acme/skill/lint@1.0.0"));
    await writeManifest(project, added);
    const removed = await readManifest(path);
    removed.artifacts = removed.artifacts.filter((ref) => ref.namespace !== "engineering");
    await writeManifest(project, removed);

    const text = await readFile(path, "utf8");
    expect(comments(text)).toEqual(comments(commented));
    expect(text).toContain("registries:\n  acme: ../acme\n  # acme:\n");
    expect(text).toContain("\n\n# `acme` for all of it.\nartifacts:\n  - acme/skill/lint@1.0.0\n");
    expect(await readManifest(path)).toEqual(removed);
  });

  // A command reads the manifest before it takes the lease, so it must never see one half written.
  test("replaces the file instead of truncating it, and leaves nothing beside it", async () => {
    await writeManifest(project, parseManifest("targets: [claude]\n"));
    const first = (await stat(path)).ino;
    await writeManifest(project, parseManifest("targets: [codex]\n"));
    expect((await stat(path)).ino).not.toBe(first);
    expect(await readdir(dirname(path))).toEqual(["manifest.yml"]);
  });

  test("refuses to write a manifest it could not read back, and leaves the file as it was", async () => {
    const before = "registries:\n  acme: ../acme\nartifacts:\n  - acme/eng/skill/lint\n";
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, before);
    const manifest = await readManifest(path);
    manifest.artifacts.push(parseRef("pr-review"));
    await expect(writeManifest(project, manifest)).rejects.toThrow(
      'Artifact "pr-review" names registry "pr-review", which is not declared',
    );
    expect(await readFile(path, "utf8")).toBe(before);
  });
});

describe("names that reach a prototype", () => {
  test("are refused as registry names", () => {
    expect(() => parseManifest("registries:\n  __proto__: /evil\n")).toThrow(
      /cannot name a registry/,
    );
    expect(() => parseManifest("registries:\n  constructor: /evil\n")).toThrow(
      /cannot name a registry/,
    );
  });
});

test("refuses every registry name a terminal cannot show as it is, saying how to rename them", () => {
  // YAML's double-quoted escapes put the raw characters in the keys.
  const text = 'registries:\n  "kit\\e]8;;x\\a": /srv/kit\n  "te\\u200Dam": /srv/team\n';
  expect(() => parseManifest(text)).toThrow(
    expect.objectContaining({
      message: expect.stringContaining(
        '"kit\\u001b]8;;x\\u0007" and "te\\u200Dam" cannot name a registry.',
      ),
      hint: expect.stringContaining("its `artifacts:` entries in manifest.yml"),
    }),
  );
});
