import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test as base } from "#test/kit/fixtures.ts";

// Each connection appends the targets it was given, so a test reads what the adapter saw.
// The skill's body sits in lint.md beside the module, so the module's source is fixed.
const ADAPTER = `import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
const body = readFileSync(new URL('lint.md', import.meta.url));
const lint = { id: 'skill_lint', kind: 'skill', group: 'team', envelope: {
  apiVersion: 'aireg.sh/v1', kind: 'skill',
  metadata: { name: 'lint', namespace: 'team', version: '1.0.0', description: 'Checks.' },
  files: [{ path: 'SKILL.md', digest: 'sha256:' + createHash('sha256').update(body).digest('hex'),
    size: body.byteLength, media_type: 'text/markdown', urls: ['x'] }] },
  files: [{ path: 'SKILL.md', locator: 'lint', executable: false }] };
export default {
  id: 'seen', displayName: 'seen', protocol: 1, artifactKinds: ['skill'],
  dispatch: { hosts: ['seen.example'] },
  capabilities: { pinsSource: false },
  connect: async (context) => {
    appendFileSync(new URL('targets.log', import.meta.url), JSON.stringify(context.targets ?? null) + '\\n');
    return {
      resolve: async () => ({ artifacts: [lint] }),
      fetch: async () => new Uint8Array(body),
      close: async () => {},
    };
  },
};
`;

const test = base.extend("seen", async ({ home: { dir: home } }) => {
  await mkdir(join(home, ".aireg"), { recursive: true, mode: 0o700 });
  await writeFile(join(home, "seen.mjs"), ADAPTER);
  await writeFile(join(home, "lint.md"), "---\nname: lint\ndescription: Checks.\n---\nrun\n");
  await writeFile(
    join(home, ".aireg", "config.yml"),
    `schemaVersion: 1\nrevision: 0\nadapters:\n  seen: ${join(home, "seen.mjs")}\naccounts: []\njobs: []\n`,
  );
  const log = join(home, "targets.log");
  return async (): Promise<unknown[]> => {
    const lines = (await readFile(log, "utf8")).trim().split("\n");
    await rm(log);
    return [...new Set(lines)].map((line) => JSON.parse(line));
  };
});

describe("an adapter's view of the run's targets", () => {
  test("is what aireg chose: `--for` over the manifest, else the manifest's", async ({
    aireg,
    seen,
  }) => {
    expect((await aireg(["init", "-y", "--for", "claude-code"])).code).toBe(0);
    const added = await aireg(["add", "https://seen.example", "--adapter", "seen", "-y"]);
    expect(added.code, added.stderr).toBe(0);
    // The probe that lists what to add reads no targets; the install after it does.
    expect(await seen()).toEqual([null, ["claude-code"]]);

    const updated = await aireg(["update", "-y", "--for", "cursor"]);
    expect(updated.code, updated.stderr).toBe(0);
    expect(await seen()).toEqual([["cursor"]]);

    const synced = await aireg(["sync", "-y"]);
    expect(synced.code, synced.stderr).toBe(0);
    expect(await seen()).toEqual([["claude-code"]]);
  });
});
