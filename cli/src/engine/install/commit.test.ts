import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect } from "vitest";
import { registerBuiltinAdapters } from "#adapters/index.ts";
import { exists } from "#core/fs/tree.ts";
import { readLock } from "#core/lock.ts";
import { recover } from "#core/plan/apply/journal.ts";
import { parseRef } from "#core/ref.ts";
import { roots as makeRoots, namespaceDir, projectionDir, type Roots } from "#core/store/paths.ts";
import { commonOptions } from "#test/kit/command.ts";
import { test } from "#test/kit/fixtures.ts";
import { capturedPrinter } from "#test/kit/printer.ts";
import { skillBody } from "#test/kit/spec-root.ts";
import { runPipeline } from "./pipeline.ts";

beforeAll(() => registerBuiltinAdapters());

async function createPluginRegistry(dir: string, folder: string, name: string): Promise<string> {
  const root = join(dir, folder);
  await mkdir(join(root, ".claude-plugin"), { recursive: true });
  await writeFile(join(root, ".claude-plugin", "plugin.json"), `${JSON.stringify({ name })}\n`);
  await mkdir(join(root, "skills", "lint"), { recursive: true });
  await writeFile(join(root, "skills", "lint", "SKILL.md"), skillBody("lint"));
  return root;
}

function codexMarketplace(homeDir: string, source: string): string {
  return join(
    homeDir,
    ".codex",
    "plugins",
    "cache",
    source,
    ".agents",
    "plugins",
    "marketplace.json",
  );
}

function codexPluginLink(homeDir: string, source: string, name: string): string {
  return join(homeDir, ".codex", "plugins", "cache", source, name, "local");
}

function codexInstallRunner(
  dir: string,
  userRoots: Roots,
  edit?: Parameters<typeof runPipeline>[0]["edit"],
) {
  const common = commonOptions({ scope: "user", targets: ["codex"], yes: true });
  return () => {
    const { printer } = capturedPrinter({ format: "json" });
    return runPipeline({
      roots: userRoots,
      common,
      printer,
      cwd: dir,
      report: { plan() {}, step() {} },
      edit,
    });
  };
}

describe("runPipeline commit ordering (#357)", () => {
  // #357: record() currently writes manifest.lock.yml before finish() runs applyRegistrations().
  // Remove .fails once the lockfile commits only after target registration succeeds.
  test.fails("rolls back manifest, keeps lockfile uncommitted, cleans up via recover, and registers on retry when add fails in target registration", async ({
    home,
  }) => {
    const dir = home.dir;
    const kit = await createPluginRegistry(dir, "kit", "toolkit");
    const userRoots = makeRoots("user", dir);
    const beforeManifest = `registries:\n  kit: ${kit}\nartifacts: []\n`;
    await mkdir(dirname(userRoots.manifest), { recursive: true });
    await writeFile(userRoots.manifest, beforeManifest);

    // Corrupt Codex's marketplace index so applyRegistrations() fails inside finish().
    const marketplace = codexMarketplace(dir, "kit");
    await mkdir(dirname(marketplace), { recursive: true });
    await writeFile(marketplace, "{broken");

    const runAdd = codexInstallRunner(dir, userRoots, ({ manifest }) => {
      manifest.artifacts.push(parseRef("kit/toolkit"));
      return {};
    });

    await expect(runAdd()).rejects.toThrow(/not valid JSON/);

    // Manifest edit rolled back and lockfile remained uncommitted.
    expect(await readFile(userRoots.manifest, "utf8")).toBe(beforeManifest);
    expect((await readLock(userRoots)).artifacts).toEqual({});

    // Recovery cleans up orphaned placements written before target registration failed.
    const pluginCopy = namespaceDir(userRoots, "kit", "toolkit");
    const pluginLink = codexPluginLink(dir, "kit", "toolkit");
    const recovered = await recover(userRoots, await readLock(userRoots), process.env);
    expect(recovered.removed).toContain(pluginCopy);
    expect(recovered.removed).toContain(pluginLink);
    expect(await exists(pluginCopy)).toBe(false);
    expect(await exists(pluginLink)).toBe(false);
    expect(await exists(userRoots.applyJournal)).toBe(false);

    // Fixing marketplace.json and retrying installs, locks, and registers the plugin cleanly.
    await rm(marketplace);
    const retried = await runAdd();

    expect(retried.applied?.added).toEqual(["toolkit"]);
    expect(Object.keys((await readLock(userRoots)).artifacts)).toEqual(["toolkit"]);
    expect(JSON.parse(await readFile(marketplace, "utf8"))).toMatchObject({
      name: "kit",
      plugins: [{ name: "toolkit" }],
    });
    expect(await readFile(join(dir, ".codex", "config.toml"), "utf8")).toContain(
      '[plugins."toolkit@kit"]',
    );
  });

  // #357: install hits the same premature lockfile commit when target registration fails,
  // causing a retry after fixing marketplace.json to skip linking and registration.
  test.fails("keeps lockfile uncommitted and registers plugin on retry when install fails in target registration", async ({
    home,
  }) => {
    const dir = home.dir;
    const kit = await createPluginRegistry(dir, "kit", "toolkit");
    const userRoots = makeRoots("user", dir);
    const manifestText = `registries:\n  kit: ${kit}\nartifacts:\n  - kit/toolkit\n`;
    await mkdir(dirname(userRoots.manifest), { recursive: true });
    await writeFile(userRoots.manifest, manifestText);

    const marketplace = codexMarketplace(dir, "kit");
    await mkdir(dirname(marketplace), { recursive: true });
    await writeFile(marketplace, "{broken");

    const runInstall = codexInstallRunner(dir, userRoots);

    await expect(runInstall()).rejects.toThrow(/not valid JSON/);
    expect((await readLock(userRoots)).artifacts).toEqual({});

    // Fixing marketplace.json and retrying recovers orphans and registers the plugin.
    await rm(marketplace);
    await runInstall();

    expect(Object.keys((await readLock(userRoots)).artifacts)).toEqual(["toolkit"]);
    expect(JSON.parse(await readFile(marketplace, "utf8"))).toMatchObject({
      name: "kit",
      plugins: [{ name: "toolkit" }],
    });
    expect(await readFile(join(dir, ".codex", "config.toml"), "utf8")).toContain(
      '[plugins."toolkit@kit"]',
    );
    expect(await exists(userRoots.applyJournal)).toBe(false);
  });

  // #357: finish() currently prunes old projections before applyRegistrations() runs,
  // deleting a previously locked plugin's projection even when registration fails.
  test.fails("does not prune old projections or commit lockfile when target registration fails", async ({
    home,
  }) => {
    const dir = home.dir;
    const legacyKit = await createPluginRegistry(dir, "kit-old", "legacy");
    const nextKit = await createPluginRegistry(dir, "kit", "toolkit");
    const userRoots = makeRoots("user", dir);
    const beforeManifest = [
      "registries:",
      `  kit-old: ${legacyKit}`,
      `  kit: ${nextKit}`,
      "artifacts:",
      "  - kit-old/legacy",
      "",
    ].join("\n");
    await mkdir(dirname(userRoots.manifest), { recursive: true });
    await writeFile(userRoots.manifest, beforeManifest);

    // Install the existing plugin cleanly so its lock row and projection are live.
    await codexInstallRunner(dir, userRoots)();
    const legacyProjection = projectionDir(userRoots, "kit-old", "legacy");
    const legacyCopy = namespaceDir(userRoots, "kit-old", "legacy");
    expect(await exists(legacyProjection)).toBe(true);
    expect(Object.keys((await readLock(userRoots)).artifacts)).toEqual(["legacy"]);

    // Corrupt the new registry's Codex marketplace.json before replacing legacy with toolkit.
    const nextMarketplace = codexMarketplace(dir, "kit");
    await mkdir(dirname(nextMarketplace), { recursive: true });
    await writeFile(nextMarketplace, "{broken");

    const runReplace = codexInstallRunner(dir, userRoots, ({ manifest }) => {
      manifest.artifacts = [parseRef("kit/toolkit")];
      return {};
    });

    await expect(runReplace()).rejects.toThrow(/not valid JSON/);

    // Lockfile, manifest, and the previously locked plugin's projection must remain intact.
    expect(await readFile(userRoots.manifest, "utf8")).toBe(beforeManifest);
    expect(Object.keys((await readLock(userRoots)).artifacts)).toEqual(["legacy"]);
    expect(await exists(legacyProjection)).toBe(true);

    // Recovery removes only the failed run's orphaned toolkit placements, keeping legacy intact.
    const toolkitCopy = namespaceDir(userRoots, "kit", "toolkit");
    const toolkitLink = codexPluginLink(dir, "kit", "toolkit");
    await recover(userRoots, await readLock(userRoots), process.env);
    expect(await exists(toolkitCopy)).toBe(false);
    expect(await exists(toolkitLink)).toBe(false);
    expect(await exists(legacyCopy)).toBe(true);
    expect(await exists(legacyProjection)).toBe(true);
  });
});
