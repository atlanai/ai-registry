import { cpSync, rmSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, vi } from "vitest";
import { registerBuiltinAdapters } from "#adapters/index.ts";
import { exists } from "#core/fs/tree.ts";
import { readLock } from "#core/lock.ts";
import { roots as makeRoots, type Roots, stagingDir } from "#core/store/paths.ts";
import { load } from "#engine/scope/load.ts";
import { manifest } from "#test/kit/builders/manifest.ts";
import { commonOptions } from "#test/kit/command.ts";
import { test } from "#test/kit/fixtures.ts";
import { skillBody, writeSpecRoot } from "#test/kit/spec-root.ts";
import { executeSync } from "./execute.ts";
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

describe("an edit saved while the copy is being published", () => {
  const copy = () => join(project, ".claude", "skills", "lint", "SKILL.md");
  const kit = () => join(dir, "kit");

  /** One job run that sends edits; `onSent` runs once the registry holds the new version. */
  async function publishing(onSent: () => void) {
    const settled: string[] = [];
    await executeSync({
      work: {
        id: "job",
        root: project,
        scope: "project",
        account: "acc_1",
        policy: { pull: "on", publish: "on", delete: "off" },
        steps: [],
      },
      account: { id: "acc_1", registry: "kit" },
      mode: "sync",
      signal: new AbortController().signal,
      hooks: {
        event: (_type, _phase, _artifact, data) => {
          if ((data as { step?: string } | undefined)?.step === "published") onSent();
        },
        item: (_artifact, _phase, item) => settled.push(`${item.disposition} ${item.outcome}`),
      },
    });
    return settled;
  }

  test("is kept when the registry serves the new version at once", async () => {
    await sync();
    await writeFile(copy(), skillBody("lint", "lint", "sent\n"));
    await publishing(() => writeFileSync(copy(), skillBody("lint", "lint", "saved since\n")));
    expect(await readFile(copy(), "utf8")).toContain("saved since");
  });

  test("still reads as an edit when the registry does not serve the new version yet", async () => {
    await sync();
    const before = join(dir, "before");
    await cp(kit(), before, { recursive: true });
    await writeFile(copy(), skillBody("lint", "lint", "sent\n"));
    await publishing(() => {
      rmSync(kit(), { recursive: true });
      cpSync(before, kit(), { recursive: true });
      writeFileSync(copy(), skillBody("lint", "lint", "saved since\n"));
    });
    expect((await readLock(roots)).artifacts.lint?.version).toBe("1.0.0");
    expect(await publishing(() => {})).toEqual(["publish changed"]);
  });

  test("changes nothing for a copy that was left alone", async () => {
    await sync();
    await writeFile(copy(), skillBody("lint", "lint", "sent\n"));
    expect(await publishing(() => {})).toEqual(["publish changed"]);
    expect(await publishing(() => {})).toEqual(["synced unchanged"]);
  });
});
