import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import type { Where } from "#core/store/paths.ts";
import type { RegisterEntry, Target, Targets } from "#core/target/contract.ts";
import { test } from "#test/kit/fixtures.ts";
import { applyRegister } from "./register.ts";

let dir: string;
let home: string;
let root: string;

test.beforeEach(async ({ tmp }) => {
  dir = tmp;
  home = join(dir, ".registry");
  root = join(dir, ".tool");
  await mkdir(join(home, "artifacts"), { recursive: true });
});
function target(register: RegisterEntry[], place?: "copy", scope?: "user"): Targets {
  const tool: Target = {
    name: "tool",
    aliases: [],
    displayName: "Tool",
    projectRoot: ".tool",
    userRoot: root,
    envHome: undefined,
    envWithin: undefined,
    detect: { env: [], binary: [], paths: [] },
    kinds: {
      plugin: {
        subdir: "plugins/{source}/{name}",
        shape: "directory",
        register,
        ...(place === undefined ? {} : { place }),
        ...(scope === undefined ? {} : { scope }),
      },
    },
    reads: {},
    category: "coding-agent",
    shared: false,
    verified: undefined,
    trust: {},
    reload: undefined,
    origin: "built-in",
  };
  return { tool };
}

const placement = (source: string, name: string) => join(root, "plugins", source, name);

const user = (): Where => ({ scope: "user", cwd: dir, env: {} });
/** The project in `dir`, whose `.tool` folder is the same root. */
const project = (): Where => ({ scope: "project", cwd: dir, env: {} });

async function place(source: string, name: string): Promise<string> {
  const at = placement(source, name);
  await mkdir(join(at, ".."), { recursive: true });
  await mkdir(join(home, "artifacts", name), { recursive: true });
  await symlink(
    join(home, "artifacts", name),
    at,
    process.platform === "win32" ? "junction" : undefined,
  );
  return at;
}

const SETTINGS: RegisterEntry = {
  file: "settings.json",
  format: "json",
  at: ["enabledPlugins"],
  value: { "{name}@{source}": true },
};

const LIST: RegisterEntry = {
  file: "config.yaml",
  format: "yaml",
  at: ["skills", "dirs"],
  append: "{root}/plugins/{source}",
};

const config = () => join(root, "config.yaml");

async function writeConfig(text: string): Promise<void> {
  await mkdir(root, { recursive: true });
  await writeFile(config(), text);
}

/** A real folder the lockfile records. */
async function copy(name: string): Promise<string> {
  const path = placement("acme", name);
  await mkdir(path, { recursive: true });
  return path;
}

const placed = (...paths: string[]) => paths.map((path) => ({ path, target: "tool" }));
const gone = (...paths: string[]) => paths.map((path) => ({ path, target: undefined }));

describe("applyRegister", () => {
  test("merges a JSON key per placement and leaves a person's keys", async () => {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "settings.json"), '{"theme":"dark","enabledPlugins":{"x@y":false}}');
    const sales = await place("acme", "sales");
    const kept = await applyRegister([{ path: sales, target: "tool" }], {
      targetTable: target([SETTINGS]),
      where: user(),
      scopeDir: home,
    });
    expect(kept).toEqual([]);
    expect(JSON.parse(await readFile(join(root, "settings.json"), "utf8"))).toEqual({
      theme: "dark",
      enabledPlugins: { "x@y": false, "sales@acme": true },
    });

    await rm(sales);
    await applyRegister([{ path: sales, target: undefined }], {
      targetTable: target([SETTINGS]),
      where: user(),
      scopeDir: home,
    });
    expect(JSON.parse(await readFile(join(root, "settings.json"), "utf8"))).toEqual({
      theme: "dark",
      enabledPlugins: { "x@y": false },
    });
  });

  test("registers nothing for a path that is not a link of ours", async () => {
    const theirs = placement("acme", "sales");
    await mkdir(theirs, { recursive: true });
    await applyRegister([{ path: theirs, target: "tool" }], {
      targetTable: target([SETTINGS]),
      where: user(),
      scopeDir: home,
    });
    await expect(readFile(join(root, "settings.json"), "utf8")).rejects.toThrow();
  });

  test("refuses a config it cannot parse rather than overwrite it", async () => {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "settings.json"), "{ not json");
    const sales = await place("acme", "sales");
    await expect(
      applyRegister([{ path: sales, target: "tool" }], {
        targetTable: target([SETTINGS]),
        where: user(),
        scopeDir: home,
      }),
    ).rejects.toThrow(/not valid JSON/);
  });

  test("leaves a list item a person wrote, even once the last copy goes", async () => {
    const before = `skills:\n  dirs:\n    - ${join(root, "plugins", "acme")} # mine too\n`;
    await writeConfig(before);
    const sales = await copy("sales");
    await applyRegister(placed(sales), {
      targetTable: target([LIST], "copy"),
      where: user(),
      scopeDir: home,
      copies: new Set([sales]),
    });
    expect(await readFile(config(), "utf8")).toBe(before);
    await rm(sales, { recursive: true });
    await applyRegister(gone(sales), {
      targetTable: target([LIST], "copy"),
      where: user(),
      scopeDir: home,
      copies: new Set(),
    });
    expect(await readFile(config(), "utf8")).toBe(before);
  });
});

const settingsIn = (folder: string): RegisterEntry => ({
  ...SETTINGS,
  file: `${folder}/settings.json`,
});

describe("applyRegister, kept to the run's target roots", () => {
  test.skipIf(process.platform === "win32")(
    "edits no config through a project's target root that links out of it",
    async () => {
      const victim = join(dir, "victim");
      await mkdir(join(victim, "plugins", "acme"), { recursive: true });
      const config = '{"enabledPlugins":{"sales@acme":true}}';
      await writeFile(join(victim, "settings.json"), config);
      await symlink(victim, root);
      const sales = placement("acme", "sales");

      const kept = await applyRegister([{ path: sales, target: undefined, recorded: "tool" }], {
        targetTable: target([SETTINGS]),
        where: project(),
        scopeDir: home,
      });

      expect(await readFile(join(victim, "settings.json"), "utf8")).toBe(config);
      expect(kept).toEqual([
        expect.objectContaining({ path: join(root, "settings.json"), reason: expect.any(String) }),
      ]);
    },
  );

  test.skipIf(process.platform === "win32")(
    "edits no config through a link below the target root, and still through a linked root",
    async () => {
      const dotfiles = join(dir, "dotfiles");
      const outside = join(dir, "outside");
      await mkdir(dotfiles, { recursive: true });
      await mkdir(outside, { recursive: true });
      await symlink(dotfiles, root);
      await symlink(outside, join(dotfiles, "nested"));
      const sales = await place("acme", "sales");

      const kept = await applyRegister([{ path: sales, target: "tool" }], {
        targetTable: target([settingsIn("real"), settingsIn("nested")]),
        where: user(),
        scopeDir: home,
      });

      expect(await readFile(join(dotfiles, "real", "settings.json"), "utf8")).toContain(
        "sales@acme",
      );
      await expect(readFile(join(outside, "settings.json"), "utf8")).rejects.toThrow();
      expect(kept.map((entry) => entry.path)).toEqual([join(root, "nested", "settings.json")]);
    },
  );
});
