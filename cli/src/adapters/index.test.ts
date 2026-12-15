import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { writeInstallRecord } from "#core/adapter/installed/record.ts";
import { loadAdapter } from "#core/adapter/load.ts";
import { sha256Hex } from "#core/fs/hash.ts";
import { homeTest as test } from "#test/kit/fixtures.ts";
import { registerBuiltinAdapters } from "./index.ts";

function configYaml(id: string, modulePath: string): string {
  return [
    "schemaVersion: 1",
    "revision: 0",
    "adapters:",
    // JSON is YAML, and quotes a Windows path's backslashes.
    `  ${id}: ${JSON.stringify(modulePath)}`,
    "accounts: []",
    "jobs: []",
    "",
  ].join("\n");
}

function adapterModule(id: string, displayName: string): string {
  return [
    "export default {",
    `  id: ${JSON.stringify(id)},`,
    `  displayName: ${JSON.stringify(displayName)},`,
    "  protocol: 1,",
    '  artifactKinds: ["skill"],',
    '  dispatch: { hosts: ["configured.example"] },',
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

describe("CLI adapter composition", () => {
  test("refuses a configured module whose bytes drifted from the install record", async () => {
    registerBuiltinAdapters();
    const home = process.env.AIREG_HOME;
    if (home === undefined) throw new Error("AIREG_HOME was not stubbed");
    const modulePath = join(home, "acme.mjs");
    const source = adapterModule("acme", "Acme");
    await writeFile(modulePath, source);
    await writeInstallRecord(modulePath, {
      id: "acme",
      sha256: sha256Hex(new TextEncoder().encode(source)),
      protocol: 1,
      dispatch: { hosts: ["configured.example"] },
    });
    await writeFile(join(home, "config.yml"), configYaml("acme", modulePath));
    await writeFile(modulePath, `${source}\n`);
    await expect(loadAdapter("acme")).rejects.toThrow(/install record/);
  });
});
