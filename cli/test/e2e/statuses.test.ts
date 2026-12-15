import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { parse } from "yaml";
import { registry } from "#test/kit/builders/registry.ts";
import { type Aireg, test as base, fileTest } from "#test/kit/fixtures.ts";
import { lockPath, writeManifestIn } from "#test/kit/scope.ts";

/** `dep/only` is deprecated and has no other version. */
async function publish(root: string): Promise<void> {
  await registry(root, { name: "acme", slug: "acme" })
    .skill("dep/only@1.0.0")
    .status("dep/only@1.0.0", "deprecated", "use fmt")
    .write();
}

const test = base
  // Read by every test and changed by none, so it is written once.
  .extend("market", { scope: "file" }, async ({ fileTmp }) => {
    const market = join(fileTmp, "market");
    await publish(market);
    return market;
  })
  .extend("added", async ({ aireg, market, project }) => {
    await declare(project, market);
    return aireg;
  });

/** What `init --for claude` and `registry add <market> --as acme` write, without running either. */
const declare = (project: string, market: string) =>
  writeManifestIn(
    project,
    `targets:\n  - claude\nregistries:\n  acme: ${JSON.stringify(market)}\nartifacts: []\n`,
  );

async function versions(project: string): Promise<Record<string, string | undefined>> {
  const lock = parse(await readFile(lockPath(project), "utf8")) as {
    artifacts: Record<string, { version?: string }>;
  };
  return Object.fromEntries(
    Object.entries(lock.artifacts).map(([name, row]) => [name, row.version]),
  );
}

const add = (aireg: Aireg, address: string) => aireg(["add", address, "-y"]);

describe("a deprecated version", () => {
  test("installs as latest, with a warning naming the reason", async ({ added, project }) => {
    const ran = await add(added, "acme/dep/skill/only");
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stderr).toContain("dep/only 1.0.0 is deprecated (use fmt).");
    expect(await versions(project)).toEqual({ only: "1.0.0" });
  });
});

describe("a registry that withholds a version", () => {
  let cli: Aireg;
  let blockedMarket: string;
  let blockedProject: string;

  /** `lint` blocked or not, and needed by `reviewer`; `format` gains a version beside it; `gate` is blocked and `sketch` a draft. */
  async function publishBlocked(options: {
    blocked: boolean;
    format: readonly string[];
  }): Promise<void> {
    const built = registry(blockedMarket, { name: "acme", slug: "acme" });
    built.skill("acme/lint@1.0.0", { body: "lint 1.0.0\n" });
    built.agent("acme/reviewer@0.1.0", { dependsOn: ["acme/skill/lint@1.0.0"] });
    for (const version of options.format) built.skill(`acme/format@${version}`, { body: version });
    built.skill("acme/gate@0.1.0").block("acme/gate@0.1.0", "leaks tokens");
    built.skill("acme/sketch@0.1.0", { status: "draft" });
    if (options.blocked) built.block("acme/lint@1.0.0", "leaks tokens");
    await built.write();
  }

  const lockedVersion = async (name: string): Promise<string | undefined> => {
    const lock = parse(await readFile(lockPath(blockedProject), "utf8")) as {
      artifacts: Record<string, { version?: string }>;
    };
    return lock.artifacts[name]?.version;
  };
  const installed = (name: string) =>
    readFile(join(blockedProject, ".claude", "skills", name, "SKILL.md"), "utf8");

  fileTest.beforeAll(async ({ aireg: run, tmp, project: dir }) => {
    [cli, blockedMarket, blockedProject] = [run, join(tmp, "market"), dir];
    await publishBlocked({ blocked: false, format: ["1.0.0"] });
    expect((await cli(["init", "-y"])).code).toBe(0);
    expect((await cli(["registry", "add", blockedMarket, "--as", "acme"])).code).toBe(0);
    for (const address of ["acme/skill/lint", "acme/skill/format", "acme/agent/reviewer"]) {
      expect((await cli(["add", address, "-y"])).code).toBe(0);
    }
  });

  describe("an installed artifact whose registry blocks it", () => {
    fileTest(
      "is kept by update, as its dependent's need, which names it and updates the rest",
      async () => {
        await publishBlocked({ blocked: true, format: ["1.0.0", "1.1.0"] });
        const updated = await cli(["update", "-y"]);
        expect(updated.code).toBe(1);
        expect(updated.stderr).toContain(
          'acme/lint 1.0.0 is blocked (leaks tokens), so "lint" was kept at 1.0.0.',
        );
        expect(updated.stderr).toContain("Run `aireg remove lint` to take it out.");
        expect(await installed("lint")).toContain("lint 1.0.0");
        expect(await lockedVersion("lint")).toBe("1.0.0");
        expect(await lockedVersion("format")).toBe("1.1.0");
      },
    );
  });

  describe("adding an artifact its registry withholds", () => {
    fileTest("refuses a blocked version, even pinned", async () => {
      const added = await cli(["add", "acme/skill/gate@0.1.0", "-y"]);
      expect(added.code).toBe(1);
      expect(added.stderr).toContain(
        "acme/gate 0.1.0 is blocked (leaks tokens), so nothing was installed.",
      );
    });

    fileTest("takes a draft only when pinned", async () => {
      const unpinned = await cli(["add", "acme/skill/sketch", "-y"]);
      expect(unpinned.code).toBe(1);
      expect(unpinned.stderr).toContain("acme/sketch 0.1.0 is a draft, so nothing was installed.");
      const pinned = await cli(["add", "acme/skill/sketch@0.1.0", "-y"]);
      expect(pinned.code, pinned.stderr).toBe(0);
      expect(await lockedVersion("sketch")).toBe("0.1.0");
    });
  });

  describe("a clone whose lockfile holds a blocked version", () => {
    fileTest(
      "fails install, after the rest installed, rather than report it up to date",
      async () => {
        for (const folder of [".registry/artifacts", ".claude", ".agents", ".codex"]) {
          await rm(join(blockedProject, folder), { recursive: true, force: true });
        }
        const installedNow = await cli(["install", "--frozen"]);
        expect(installedNow.code).toBe(1);
        expect(installedNow.stderr).toContain(
          'acme/lint 1.0.0 is blocked (leaks tokens), so "lint" is not installed.',
        );
        expect(installedNow.stderr).toContain("Run `aireg remove lint` to take it out.");
        expect(await installed("format")).toContain("1.1.0");
        expect(await lockedVersion("lint")).toBe("1.0.0");
      },
    );
  });
});
