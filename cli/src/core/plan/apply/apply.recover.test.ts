import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect } from "vitest";
import { buildEnvelope, contentDigest } from "#adapter/index.ts";
import { sha256 } from "#adapter/spec/canonical.ts";
import { posixRelative, readTextIfPresent } from "#core/fs/path.ts";
import { exists } from "#core/fs/tree.ts";
import { emptyLock, type Lock, readLock, writeLock } from "#core/lock.ts";
import { listBackups } from "#core/store/backups.ts";
import {
  artifactPath,
  roots as makeRoots,
  namespaceDir,
  projectionDir,
  type Roots,
  stagingDir,
  stagingPath,
} from "#core/store/paths.ts";
import { lock as lockOf } from "#test/kit/builders/lock.ts";
import { emptyPlan } from "#test/kit/builders/plan.ts";
import { test } from "#test/kit/fixtures.ts";
import { apply } from "./apply.ts";
import { recover } from "./journal.ts";

let home: string;
let roots: Roots;
let env: NodeJS.ProcessEnv;

function locked(): Lock {
  return lockOf()
    .registry("mkt", {
      location: "https://example.test/mkt.git",
      key: "sha256:test",
      revision: "a".repeat(40),
    })
    .artifact("lint", {
      id: "skills/lint",
      address: "skills/lint",
      path: "artifacts/copy",
      content: "sha256:upstream",
      digest: "sha256:1",
      links: [{ target: "claude-code", path: ".claude/skills/lint", mode: "symlink" }],
    })
    .build();
}

test.beforeEach(async ({ tmp }) => {
  home = tmp;
  env = { ...process.env, AIREG_HOME: join(home, ".registry-home") };
  roots = makeRoots("project", home, env);
});

async function journal(writes: string[], at: Roots = roots): Promise<void> {
  await mkdir(dirname(at.applyJournal), { recursive: true });
  await writeFile(at.applyJournal, JSON.stringify({ writes }));
}

describe("recover", () => {
  // The journal records staged writes as well as links, so claiming only links
  // would make recovery delete the artifact's one writable copy, edits included.
  test("keeps the copy the lock still owns", async () => {
    const lock = locked();
    const staged = resolve(roots.base, "artifacts/copy");
    await mkdir(staged, { recursive: true });
    await writeFile(join(staged, "SKILL.md"), "work in progress\n");

    const link = resolve(roots.base, ".claude/skills/lint");
    await journal([staged, link]);

    const { removed } = await recover(roots, lock, env);

    expect(removed).toEqual([]);
    expect(await exists(join(staged, "SKILL.md"))).toBe(true);
    expect(await exists(roots.applyJournal)).toBe(false);
  });

  test("still removes a path the lock has forgotten", async () => {
    const staged = join(stagingDir(env), "mkt", "mkt", "skill", "lint", "0");
    await mkdir(staged, { recursive: true });
    await writeFile(join(staged, "SKILL.md"), "orphan\n");
    await journal([staged]);

    const { removed } = await recover(roots, locked(), env);

    expect(removed).toEqual([staged]);
    expect(await exists(staged)).toBe(false);
  });

  // Recovery checks every entry as it would one from the lock, wherever the journal came from.
  test("never removes a journal path outside what aireg places", async ({ tmp }) => {
    const outside = tmp;
    const project = join(home, "src");
    await mkdir(project, { recursive: true });
    await mkdir(join(outside, "keys"));
    // A committed symlink passes a check on the path alone.
    await mkdir(join(home, ".claude"), { recursive: true });
    await symlink(outside, join(home, ".claude", "skills"));
    await mkdir(join(home, ".cursor"), { recursive: true });
    await symlink("/", join(home, ".cursor", "skills"));
    const writes = [
      outside,
      project,
      home,
      "../..",
      join(home, ".claude", "skills", "keys"),
      join(home, ".cursor", "skills", relative("/", join(outside, "keys"))),
    ];
    await journal(writes);

    expect((await recover(roots, emptyLock(), env)).removed).toEqual([]);
    for (const dir of [outside, project, join(outside, "keys")]) {
      expect(await exists(dir)).toBe(true);
    }
    expect(await exists(roots.applyJournal)).toBe(false);
  });
});

describe("shared staging cache and empty journal (#357)", () => {
  // #357: recover() currently removes journaled paths under <AIREG_HOME>/cache/.staging/.
  test.fails("never deletes a shared staging cache entry, even if a journal names it", async () => {
    const shared = stagingPath(`sha256:${"a".repeat(64)}`, env);
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, "SKILL.md"), "shared cache\n");
    await journal([shared]);

    const recovered = await recover(roots, emptyLock(), env);

    expect(recovered.removed).toEqual([]);
    expect(await readFile(join(shared, "SKILL.md"), "utf8")).toBe("shared cache\n");
    expect(await exists(roots.applyJournal)).toBe(false);
  });

  // #357: stage() currently calls remove(action.to) when fetch throws, deleting shared cache data.
  test.fails("does not delete a shared staging cache entry when staging fails", async () => {
    const shared = stagingPath(`sha256:${"b".repeat(64)}`, env);
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, "SKILL.md"), "in use by another scope\n");
    const plan = emptyPlan();
    plan.actions.push({
      kind: "stage",
      name: "lint",
      source: "mkt",
      path: "skills/lint",
      to: shared,
    });

    const result = await apply({
      plan,
      roots,
      fetch: async () => {
        throw new Error("transient network failure");
      },
      env,
    });

    expect(result.unstaged).toHaveLength(1);
    expect(await readFile(join(shared, "SKILL.md"), "utf8")).toBe("in use by another scope\n");
  });

  // #357: recover() returns early when writes is empty without deleting roots.applyJournal.
  test.fails("removes an empty journal left when a run crashes before writing", async () => {
    await journal([]);
    expect(await exists(roots.applyJournal)).toBe(true);

    const recovered = await recover(roots, emptyLock(), env);

    expect(recovered).toEqual({ removed: [], skipped: [] });
    expect(await exists(roots.applyJournal)).toBe(false);
  });
});

interface FaultFixture {
  userRoots: Roots;
  plan: ReturnType<typeof emptyPlan>;
  fetch: Parameters<typeof apply>[0]["fetch"];
  paths: {
    sharedStaging: string;
    freshACopy: string;
    untouchedClone: string;
    lockedCopy: string;
    lockedLink: string;
    foreignUnowned: string;
    foreignBackup: string;
    codexLink: string;
  };
  backupStepIndex: number;
}

const FAULT_CRASH_POINTS = [
  [0, "stage"],
  [1, "clone (fresh)"],
  [2, "clone (untouched)"],
  [3, "link (locked)"],
  [4, "link (unowned)"],
  [5, "link (backup)"],
  [6, "link (codex plugin)"],
  [7, "configure"],
  [8, "record"],
  [9, "finish"],
] as const;

async function setupFaultFixture(dir: string): Promise<FaultFixture> {
  const userRoots = makeRoots("user", dir, process.env);

  // Staged source bytes for fresh-a, MCP server config, and Codex plugin content.
  const sourceA = join(dir, "source-a");
  await mkdir(sourceA, { recursive: true });
  const freshBytes = "fresh skill\n";
  await writeFile(join(sourceA, "SKILL.md"), freshBytes);
  const envelopeA = buildEnvelope({
    kind: "skill",
    metadata: { name: "fresh-a" },
    files: [{ path: "SKILL.md", digest: sha256(freshBytes), size: freshBytes.length }],
  });

  const mcpSource = join(dir, "mcp-source");
  await mkdir(mcpSource, { recursive: true });
  await writeFile(
    join(mcpSource, "server.json"),
    JSON.stringify({
      name: "com.example/demo",
      version: "1.0.0",
      packages: [
        {
          registryType: "npm",
          identifier: "@example/demo-mcp",
          version: "1.0.0",
          transport: { type: "stdio" },
        },
      ],
    }),
  );

  const pluginContent = namespaceDir(userRoots, "mkt", "toolkit");
  await mkdir(join(pluginContent, "skills", "lint"), { recursive: true });
  await writeFile(join(pluginContent, "skills", "lint", "SKILL.md"), "plugin skill\n");

  // Pre-existing paths that must never be lost to recovery.
  const sharedStaging = stagingPath(`sha256:${"c".repeat(64)}`, process.env);
  await mkdir(sharedStaging, { recursive: true });
  await writeFile(join(sharedStaging, "SKILL.md"), "shared staging cache\n");

  const lockedCopy = artifactPath(
    userRoots,
    "mkt",
    "mkt",
    "skill",
    "locked-skill",
    "skills/locked-skill",
  );
  await mkdir(lockedCopy, { recursive: true });
  await writeFile(join(lockedCopy, "SKILL.md"), "locked skill\n");
  const lockedLink = join(dir, ".claude", "skills", "locked-skill");
  await mkdir(dirname(lockedLink), { recursive: true });
  await symlink(lockedCopy, lockedLink);

  const untouchedClone = artifactPath(
    userRoots,
    "mkt",
    "mkt",
    "skill",
    "untouched-b",
    "skills/untouched-b",
  );
  await mkdir(untouchedClone, { recursive: true });
  await writeFile(join(untouchedClone, "SKILL.md"), "pre-existing clone dir\n");

  const foreignUnowned = join(dir, ".claude", "skills", "foreign-unowned");
  await mkdir(foreignUnowned, { recursive: true });
  await writeFile(join(foreignUnowned, "SKILL.md"), "user unowned skill\n");

  const foreignBackup = join(dir, ".claude", "skills", "foreign-backup");
  await mkdir(foreignBackup, { recursive: true });
  await writeFile(join(foreignBackup, "SKILL.md"), "user file before backup\n");

  const beforeLock = lockOf()
    .registry("mkt", {
      location: "https://example.test/mkt.git",
      key: "sha256:test",
      revision: "a".repeat(40),
    })
    .artifact("locked-skill", {
      id: "skills/locked-skill",
      address: "skills/locked-skill",
      path: posixRelative(userRoots.base, lockedCopy),
      content: "sha256:locked",
      digest: "sha256:1",
      links: [
        {
          target: "claude-code",
          path: posixRelative(userRoots.base, lockedLink),
          mode: "symlink",
        },
      ],
    })
    .build();
  await writeLock(userRoots, beforeLock);

  const freshACopy = artifactPath(userRoots, "mkt", "mkt", "skill", "fresh-a", "skills/fresh-a");
  const toolkitProjection = projectionDir(userRoots, "mkt", "toolkit");
  const codexLink = join(dir, ".codex", "plugins", "cache", "mkt", "toolkit", "local");
  const codexMarketplace = join(
    dir,
    ".codex",
    "plugins",
    "cache",
    "mkt",
    ".agents",
    "plugins",
    "marketplace.json",
  );
  await mkdir(dirname(codexMarketplace), { recursive: true });
  await writeFile(codexMarketplace, "{broken");

  const afterLock = lockOf()
    .registry("mkt", {
      location: "https://example.test/mkt.git",
      key: "sha256:test",
      revision: "a".repeat(40),
    })
    .artifact("locked-skill", beforeLock.artifacts["locked-skill"]!)
    .artifact("fresh-a", {
      id: "skills/fresh-a",
      address: "skills/fresh-a",
      path: posixRelative(userRoots.base, freshACopy),
      content: contentDigest(envelopeA),
      digest: "sha256:2",
      links: [],
    })
    .artifact("toolkit", {
      id: "plugins/toolkit",
      address: "plugins/toolkit",
      kind: "plugin",
      path: posixRelative(userRoots.base, pluginContent),
      content: "sha256:toolkit",
      digest: "sha256:3",
      links: [
        {
          target: "codex",
          path: posixRelative(userRoots.base, codexLink),
          mode: "symlink",
        },
      ],
    })
    .build();

  const plan = emptyPlan();
  plan.actions.push(
    { kind: "stage", name: "fresh-a", source: "mkt", path: "skills/fresh-a", to: sharedStaging },
    { kind: "clone", name: "fresh-a", from: sourceA, to: freshACopy },
    // untouched-b has no stage step, so cloneInto skips without touching untouchedClone.
    { kind: "clone", name: "untouched-b", from: sourceA, to: untouchedClone },
    {
      kind: "link",
      name: "locked-skill",
      target: "claude-code",
      from: lockedCopy,
      to: lockedLink,
      copy: false,
      recorded: "symlink",
    },
    {
      kind: "link",
      name: "foreign-unowned",
      target: "claude-code",
      from: freshACopy,
      to: foreignUnowned,
      copy: false,
    },
    {
      kind: "link",
      name: "foreign-backup",
      target: "claude-code",
      from: freshACopy,
      to: foreignBackup,
      copy: false,
      recorded: "symlink",
    },
    {
      kind: "link",
      name: "toolkit",
      target: "codex",
      from: toolkitProjection,
      to: codexLink,
      copy: false,
      fan: true,
      plugin: true,
      content: pluginContent,
    },
    {
      kind: "configure",
      name: "demo-mcp",
      target: "codex",
      to: join(dir, ".codex", "config.toml"),
      at: ["mcp_servers", "demo"],
      mapping: {
        shape: "config",
        file: "config.toml",
        format: "toml",
        at: ["mcp_servers", "{name}"],
        codec: { id: "mcp-codex" },
        transports: ["stdio", "streamable-http"],
      },
      from: mcpSource,
      server: undefined,
    },
    { kind: "record", lock: afterLock },
  );

  const fetch: Parameters<typeof apply>[0]["fetch"] = async () => ({
    path: sourceA,
    root: sourceA,
    contentId: contentDigest(envelopeA),
    envelope: envelopeA,
    dropped: [],
  });

  return {
    userRoots,
    plan,
    fetch,
    paths: {
      sharedStaging,
      freshACopy,
      untouchedClone,
      lockedCopy,
      lockedLink,
      foreignUnowned,
      foreignBackup,
      codexLink,
    },
    backupStepIndex: 5,
  };
}

async function foreignBackupPreserved(crashAt: number, fixture: FaultFixture): Promise<boolean> {
  const expected = "user file before backup\n";
  if (crashAt <= fixture.backupStepIndex) {
    return (await readTextIfPresent(join(fixture.paths.foreignBackup, "SKILL.md"))) === expected;
  }
  const runs = await listBackups(fixture.userRoots);
  for (const run of runs) {
    for (const item of run.items) {
      if ((await readTextIfPresent(join(item.path, "SKILL.md"))) === expected) return true;
    }
  }
  return false;
}

describe("fault-injection recovery across every apply step boundary (#357)", () => {
  // Baseline invariant that already holds: pre-existing unowned paths (recorded: undefined)
  // and previously locked artifacts survive crashes before record().
  test("preserves unowned link targets and already-locked artifacts when crashing before record", async ({
    home,
  }) => {
    const fixture = await setupFaultFixture(home.dir);
    let step = 0;

    await expect(
      apply({
        plan: fixture.plan,
        roots: fixture.userRoots,
        fetch: fixture.fetch,
        env: process.env,
        onStep: () => {
          if (step++ === 1) throw new Error("simulated crash at clone");
        },
      }),
    ).rejects.toThrow(/simulated crash/);

    await recover(fixture.userRoots, await readLock(fixture.userRoots), process.env);

    expect(await readFile(join(fixture.paths.foreignUnowned, "SKILL.md"), "utf8")).toBe(
      "user unowned skill\n",
    );
    expect(await readFile(join(fixture.paths.lockedCopy, "SKILL.md"), "utf8")).toBe(
      "locked skill\n",
    );
    expect(await exists(fixture.paths.lockedLink)).toBe(true);
    expect(Object.keys((await readLock(fixture.userRoots)).artifacts)).toEqual(["locked-skill"]);
  });

  // #357: Pre-populated journaling deletes untouched clone destinations, backup-pending paths,
  // and shared staging cache entries on crash, and record() commits the lockfile before finish().
  test.fails.for(FAULT_CRASH_POINTS)(
    "preserves every unowned path, locked artifact, shared cache entry, and lockfile on crash at step %i (%s)",
    async ([crashAt], { home }) => {
      const fixture = await setupFaultFixture(home.dir);
      let step = 0;

      const expectedError =
        crashAt === fixture.plan.actions.length
          ? /not valid JSON/
          : new RegExp(`simulated crash at step ${crashAt}`);
      const expectedSteps =
        crashAt === fixture.plan.actions.length ? fixture.plan.actions.length : crashAt + 1;

      await expect(
        apply({
          plan: fixture.plan,
          roots: fixture.userRoots,
          fetch: fixture.fetch,
          env: process.env,
          onStep: () => {
            if (step++ === crashAt) throw new Error(`simulated crash at step ${crashAt}`);
          },
        }),
      ).rejects.toThrow(expectedError);
      expect(step).toBe(expectedSteps);

      await recover(fixture.userRoots, await readLock(fixture.userRoots), process.env);

      // No pre-existing unowned path, untouched clone dir, locked artifact, or shared cache is lost.
      expect(await readFile(join(fixture.paths.sharedStaging, "SKILL.md"), "utf8")).toBe(
        "shared staging cache\n",
      );
      expect(await readFile(join(fixture.paths.untouchedClone, "SKILL.md"), "utf8")).toBe(
        "pre-existing clone dir\n",
      );
      expect(await readFile(join(fixture.paths.foreignUnowned, "SKILL.md"), "utf8")).toBe(
        "user unowned skill\n",
      );
      expect(await foreignBackupPreserved(crashAt, fixture)).toBe(true);
      expect(await readFile(join(fixture.paths.lockedCopy, "SKILL.md"), "utf8")).toBe(
        "locked skill\n",
      );
      expect(await exists(fixture.paths.lockedLink)).toBe(true);

      // Lockfile stays at beforeLock, orphaned fresh placements are cleaned up, journal is removed.
      expect(Object.keys((await readLock(fixture.userRoots)).artifacts)).toEqual(["locked-skill"]);
      expect(await exists(fixture.paths.freshACopy)).toBe(false);
      expect(await exists(fixture.paths.codexLink)).toBe(false);
      expect(await exists(fixture.userRoots.applyJournal)).toBe(false);
    },
  );
});
