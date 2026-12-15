import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, vi } from "vitest";
import { registerBuiltinAdapters } from "#adapters/index.ts";
import { exists } from "#core/fs/tree.ts";
import { roots as makeRoots, type Roots, stagingDir } from "#core/store/paths.ts";
import { load } from "#engine/scope/load.ts";
import { manifest } from "#test/kit/builders/manifest.ts";
import { commonOptions } from "#test/kit/command.ts";
import { test } from "#test/kit/fixtures.ts";
import { skillBody, writeSpecRoot } from "#test/kit/spec-root.ts";
import { applyLocal } from "./local.ts";
import { scan } from "./scan.ts";

const COMMON = commonOptions({ scope: "project", targets: ["claude-code"], yes: true });

let dir: string;
let project: string;
let roots: Roots;

beforeAll(() => registerBuiltinAdapters());

test.beforeEach(async ({ tmp }) => {
  dir = tmp;
  vi.stubEnv("AIREG_HOME", join(dir, "aireg"));
  vi.stubEnv("AIREG_USER_SCOPE", join(dir, "user"));
  const kit = join(dir, "kit");
  await writeSpecRoot(kit, [
    {
      namespace: "kit",
      kind: "skill",
      name: "lint",
      versions: [{ version: "1.0.0", files: { "SKILL.md": skillBody("lint") } }],
    },
  ]);
  project = join(dir, "project");
  await manifest().registry("kit", kit).artifacts("kit/kit/skill/lint").write(project);
  roots = makeRoots("project", project);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  // Writable again, so the kit can remove the folder.
  await chmod(join(project, ".claude"), 0o755).catch(() => {});
});

async function sync() {
  const loaded = await load(COMMON, project);
  const found = await scan(loaded, COMMON);
  return applyLocal({
    loaded,
    common: COMMON,
    scan: found,
    names: new Set(["lint"]),
    published: new Map(),
    force: false,
    onStep: () => {},
  });
}

describe("applyLocal", () => {
  test("cleans what a crashed run left before writing a journal of its own", async () => {
    const orphan = join(stagingDir(), "kit", "kit", "skill", "gone", "0");
    await mkdir(orphan, { recursive: true });
    await writeFile(join(orphan, "SKILL.md"), "left behind\n");
    await mkdir(dirname(roots.applyJournal), { recursive: true });
    await writeFile(roots.applyJournal, JSON.stringify({ writes: [orphan] }));

    await sync();

    expect(await exists(orphan)).toBe(false);
  });
});
