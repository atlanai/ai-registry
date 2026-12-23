import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";

// Prints the argv it was handed, so a test reads what aireg passed on.
const ADAPTER = `const run = async ({ argv, printer }) => printer.info('adapter ' + JSON.stringify(argv));
export default {
  id: 'kit', displayName: 'kit', protocol: 1, artifactKinds: ['skill'],
  dispatch: { hosts: ['kit.example'] },
  capabilities: { pinsSource: false },
  connect: async () => ({ resolve: async () => ({ artifacts: [] }), fetch: async () => new Uint8Array(), close: async () => {} }),
  extend: { kindActions: [{
    kind: 'mcp_server',
    summary: 'Manage MCP servers',
    actions: [
      { name: 'list', summary: 'List them' },
      { name: 'import', summary: 'Import them', options: [{ flag: '--dry-run', describe: 'Change nothing' }] },
      { name: 'new', summary: 'Not this one' },
    ],
    load: async () => ({ run }),
  }] },
};
`;

test("an adapter's actions join a kind's command, in a registry of other kinds too", async ({
  aireg,
  home,
  project,
}) => {
  await mkdir(join(home.dir, ".aireg"), { recursive: true, mode: 0o700 });
  await writeFile(join(home.dir, "kit.mjs"), ADAPTER);
  await writeFile(
    join(home.dir, ".aireg", "config.yml"),
    `schemaVersion: 1\nrevision: 0\nadapters:\n  kit: ${join(home.dir, "kit.mjs")}\naccounts: []\njobs: []\n`,
  );
  const said = async (...argv: string[]) => (await aireg(argv)).stdout.trim();

  expect(await said("mcp")).toBe("adapter []");
  expect(await said("mcp", "import", "new", "--dry-run")).toBe(
    'adapter ["import","new","--dry-run"]',
  );
  expect(await said("mcp", "--help")).toMatch(/list +List them\n +import +Import them\n +new +Cre/);
  expect(await said("mcp", "import", "--help")).toContain("--dry-run");
  expect((await aireg(["mcp", "nope"])).stderr).toContain("Use list, import, new or bump.");
  const address = (await aireg(["mcp", "https://docs.example.com/mcp?key=synthetic"])).stderr;
  expect(address).toContain('Unknown mcp action "<address>"');
  const made = await aireg(["mcp", "--namespace", "import", "new", "demo", "-y"]);
  expect(made.stdout, made.stderr).toMatch(/demo.server\.json/);

  await writeFile(
    join(project, "registry.json"),
    JSON.stringify({ kind: "registry", format_version: 1, name: "s", kinds: [{ name: "skill" }] }),
  );
  expect(await said("mcp", "list")).toBe('adapter ["list"]');
  const refused = await aireg(["mcp", "new", "demo"]);
  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain("This registry does not list the kind mcp_server");
});
