import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, vi } from "vitest";
import { ADAPTER_PROTOCOL } from "#adapter/index.ts";
import { loadAdapter, registerBuiltinAdapter } from "#core/adapter/load.ts";
import { readConfig } from "#core/config/repository.ts";
import { OlderCliError } from "#core/engines.ts";
import { sha256Hex } from "#core/fs/hash.ts";
import { ADAPTER_MODULE_FILE } from "#core/product.ts";
import { adapterDataDir, adapterModulePath } from "#core/store/paths.ts";
import { homeTest as test } from "#test/kit/fixtures.ts";
import { installRecordPath, parseInstallRecord } from "./record.ts";
import { adapterSpecifier, unpinAdapter, writeInstalled } from "./store.ts";

// A build from source runs any adapter, so a test stands in for a released one.
const running = vi.hoisted(() => ({ version: undefined as string | undefined }));

vi.mock("#core/version.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#core/version.ts")>();
  return {
    ...actual,
    get VERSION() {
      return running.version ?? actual.VERSION;
    },
  };
});

// The built-in ids are the ones the composition root registers.
beforeAll(() => {
  registerBuiltinAdapter("git", async () => ({}));
  registerBuiltinAdapter("local", async () => ({}));
});

afterEach(() => {
  running.version = undefined;
});

function adapterSource(
  id: string,
  hosts: readonly string[] = ["example.test"],
  aireg?: string,
): string {
  return [
    "export default {",
    `  id: ${JSON.stringify(id)},`,
    ...(aireg === undefined ? [] : [`  engines: { aireg: ${JSON.stringify(aireg)} },`]),
    `  displayName: ${JSON.stringify(id)},`,
    `  protocol: ${ADAPTER_PROTOCOL},`,
    '  artifactKinds: ["skill"],',
    `  dispatch: { hosts: ${JSON.stringify(hosts)} },`,
    "  capabilities: { pinsSource: false },",
    "  connect: async () => ({",
    "    resolve: async () => ({ artifacts: [] }),",
    "    fetch: async () => new Uint8Array(),",
    "    close: async () => {},",
    "  }),",
    "};",
    "",
  ].join("\n");
}

describe("adapter store", () => {
  test("writes the module, an install record, and unpins the managed tree", async () => {
    const bytes = new TextEncoder().encode(adapterSource("acme", ["configured.example"]));
    const specifier = await writeInstalled("acme", "1.4.0", bytes);
    expect(specifier).toBe(adapterSpecifier("acme", "1.4.0"));

    const path = adapterModulePath("acme", "1.4.0", ADAPTER_MODULE_FILE);
    expect(await readFile(path, "utf8")).toBe(adapterSource("acme", ["configured.example"]));
    expect((await readConfig()).adapters.acme).toBe(specifier);

    const record = parseInstallRecord(await readFile(installRecordPath(path), "utf8"));
    expect(record).toEqual({
      id: "acme",
      sha256: sha256Hex(bytes),
      protocol: ADAPTER_PROTOCOL,
      dispatch: { hosts: ["configured.example"] },
    });

    const data = join(adapterDataDir("acme"), "state.db");
    await writeFile(data, "keep");
    await unpinAdapter("acme");
    expect((await readConfig()).adapters.acme).toBeUndefined();
    await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(data, "utf8")).toBe("keep");
  });

  test("deletes the version a newer install replaces", async () => {
    const bytes = new TextEncoder().encode(adapterSource("acme"));
    await writeInstalled("acme", "1.4.0", bytes);
    await writeFile(join(adapterDataDir("acme"), "state.db"), "keep");
    await writeInstalled("acme", "1.5.0", bytes);

    expect((await readConfig()).adapters.acme).toBe(adapterSpecifier("acme", "1.5.0"));
    expect((await readdir(adapterDataDir("acme"))).sort()).toEqual(["1.5.0", "state.db"]);
  });

  test("deletes every installed version on unpin, not only the pinned one", async () => {
    const bytes = new TextEncoder().encode(adapterSource("acme"));
    const left = adapterModulePath("acme", "1.3.0", ADAPTER_MODULE_FILE);
    await mkdir(join(left, ".."), { recursive: true });
    await writeFile(left, "an older install");
    await writeInstalled("acme", "1.4.0", bytes);
    await writeFile(join(adapterDataDir("acme"), "state.db"), "keep");

    await unpinAdapter("acme");
    expect(await readdir(adapterDataDir("acme"))).toEqual(["state.db"]);
  });

  test.for([
    {
      running: "0.2.0",
      aireg: ">=0.3.0",
      message: 'The "acme" adapter needs aireg 0.3.0 or later; this is 0.2.0.',
      updates: true,
    },
    {
      running: "0.3.0",
      aireg: "^0.3.0",
      message: 'The "acme" adapter\'s `engines.aireg` must be a plain version such as 0.3.0.',
      updates: false,
    },
    {
      running: undefined,
      aireg: "0.3.0-beta.1",
      message: 'The "acme" adapter\'s `engines.aireg` must be a plain version such as 0.3.0.',
      updates: false,
    },
  ])("keeps the pinned version when the new one asks for aireg $aireg", async (row) => {
    running.version = row.running;
    await writeInstalled("acme", "1.4.0", new TextEncoder().encode(adapterSource("acme")));
    const newer = new TextEncoder().encode(adapterSource("acme", ["example.test"], row.aireg));

    const error = await writeInstalled("acme", "1.5.0", newer).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: row.message });
    expect(error instanceof OlderCliError).toBe(row.updates);
    expect((await readConfig()).adapters.acme).toBe(adapterSpecifier("acme", "1.4.0"));
    expect(await readdir(adapterDataDir("acme"))).toEqual(["1.4.0"]);
  });

  test("installs an adapter whose aireg this one meets, and a build from source any", async () => {
    running.version = "0.3.0";
    const needs = new TextEncoder().encode(adapterSource("acme", ["example.test"], ">=0.3.0"));
    await writeInstalled("acme", "1.5.0", needs);
    running.version = undefined;
    const far = new TextEncoder().encode(adapterSource("acme", ["example.test"], ">=9.0.0"));
    await writeInstalled("acme", "1.6.0", far);
    expect((await readConfig()).adapters.acme).toBe(adapterSpecifier("acme", "1.6.0"));
  });

  test("refuses to load an installed adapter this aireg has fallen below", async () => {
    running.version = "0.3.0";
    const needs = new TextEncoder().encode(adapterSource("acme", ["example.test"], ">=0.3.0"));
    await writeInstalled("acme", "1.5.0", needs);
    // A rollback, or an older aireg sharing the home.
    running.version = "0.2.9";
    await expect(loadAdapter("acme")).rejects.toMatchObject({ needs: "0.3.0" });
  });

  test("refuses to install a built-in adapter", async () => {
    const bytes = new TextEncoder().encode(adapterSource("git"));
    await expect(writeInstalled("git", "1.0.0", bytes)).rejects.toThrow(/built into aireg/);
  });
});
