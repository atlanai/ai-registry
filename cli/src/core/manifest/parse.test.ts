import { mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, vi } from "vitest";
import { parseRef } from "#core/ref.ts";
import { roots } from "#core/store/paths.ts";
import { test } from "#test/kit/fixtures.ts";
import { parseManifest } from "./parse.ts";
import { readManifest, writeManifest } from "./repository.ts";

// A release's version, so a manifest can ask for one older or newer than this CLI.
vi.mock("#core/version.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#core/version.ts")>()),
  VERSION: "0.5.0",
}));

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

  test("takes an exact version only", () => {
    const message =
      '`version` of export ".claude/agents/reviewer.md" must be an exact version, such as 2.0.0.';
    expect(refused(entry("    version: '2.0'\n"))).toThrow(message);
    expect(refused(entry("    version: 2.0\n"))).toThrow(message);
    expect(refused(entry("    version: ^2.0.0\n"))).toThrow(message);
    expect(refused(entry("    version: 2.0.0+build.1\n"))).toThrow(message);
    expect(read(entry("    version: 2.0.0-rc.1\n")).exports[0]?.version).toBe("2.0.0-rc.1");
  });
});

describe("engines", () => {
  test("says a newer aireg is needed, not that a key it added is unknown", () => {
    const newer = (rest: string) => () => parseManifest(`engines:\n  aireg: 99.0.0\n${rest}`);
    const needed = "This project needs aireg 99.0.0 or later; this CLI is 0.5.0.";
    expect(newer("overrides: {}\n")).toThrow(needed);
    expect(
      newer("registries: { kit: acme/kit }\nartifacts:\n  - { ref: kit/lint, pin: 1 }\n"),
    ).toThrow(needed);
    expect(newer("overrides: {}\n")).toThrow(
      expect.objectContaining({ code: "error", hint: "Run `aireg self update`." }),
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

  test("refuses a project's .registry that links out of the project", async ({ tmp }) => {
    const elsewhere = join(await realpath(tmp), "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, dirname(path));
    await expect(writeManifest(project, parseManifest("targets: [claude]\n"))).rejects.toThrow(
      "is a symlink in a managed path",
    );
    expect(await readdir(elsewhere)).toEqual([]);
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

test("never writes registries that would share a storage folder", async ({ tmp }) => {
  const project = roots("project", tmp);
  await writeManifest(project, parseManifest("registries:\n  Team: ../b\n"));
  const before = await readFile(project.manifest, "utf8");
  const manifest = await readManifest(project.manifest);
  manifest.registries.team = { location: "../a", adapter: undefined, config: {} };

  await expect(writeManifest(project, manifest)).rejects.toThrow(
    'Registries "Team" and "team" would share the folder .registry/artifacts/team.',
  );
  expect(await readFile(project.manifest, "utf8")).toBe(before);
});
