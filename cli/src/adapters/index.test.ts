import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { writeInstallRecord } from "#core/adapter/installed/record.ts";
import { adapterFor, loadAdapter } from "#core/adapter/load.ts";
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

function adapterModule(id: string, displayName: string, extra = ""): string {
  return [
    extra,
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

describe("a configured adapter", () => {
  test("is scored from its install record, never imported for a URL it does not claim", async () => {
    registerBuiltinAdapters();
    const home = process.env.AIREG_HOME;
    if (home === undefined) throw new Error("AIREG_HOME was not stubbed");
    const marker = join(home, "imported");
    const modulePath = join(home, "bomb.mjs");
    const source = adapterModule(
      "bomb",
      "Bomb",
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "yes");\n`,
    ).replace('hosts: ["configured.example"]', 'hosts: ["bomb.example"]');
    const bytes = new TextEncoder().encode(source);
    await writeFile(modulePath, bytes);
    await writeInstallRecord(modulePath, {
      id: "bomb",
      sha256: sha256Hex(bytes),
      protocol: 1,
      dispatch: { hosts: ["bomb.example"] },
    });
    await writeFile(join(home, "config.yml"), configYaml("bomb", modulePath));

    expect((await adapterFor("https://github.com/acme/kit", undefined)).id).toBe("git");
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await adapterFor("https://bomb.example/x", undefined)).id).toBe("bomb");
    expect(await readFile(marker, "utf8")).toBe("yes");
  });

  test("is refused once its bytes drift from the install record", async () => {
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
