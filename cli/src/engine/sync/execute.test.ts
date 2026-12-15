import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { Account } from "#core/config/model.ts";
import type { SyncItem } from "#core/sync/model.ts";
import type { Loaded } from "#engine/scope/load.ts";
import { test } from "#test/kit/fixtures.ts";
import { testRoot } from "#test/kit/temp.ts";
import { executeSync } from "./execute.ts";
import type { Scan } from "./scan.ts";
import type { ScopeWork } from "./work.ts";

const REGISTRY = "shop";
const ENDPOINT = "https://shop.test/";

// Enough of a scope for the import step to find an empty list, not a path built from undefined.
const loaded = {
  roots: {
    scope: "project",
    cwd: testRoot(),
    artifacts: join(testRoot(), "aireg-execute-test-artifacts"),
    base: testRoot(),
  },
  manifest: {
    registries: { [REGISTRY]: { location: ENDPOINT, adapter: "acme", config: {} } },
  },
  lock: { registries: {}, artifacts: {} },
  targetTable: {},
} as unknown as Loaded;

const job: ScopeWork = {
  id: "job-1",
  root: "/project",
  scope: "project",
  account: "account-1",
  policy: { pull: "on", publish: "on", delete: "on" },
  steps: [],
};

const account: Account = {
  id: "account-1",
  registry: REGISTRY,
};

function item(name: string, disposition: SyncItem["disposition"]): SyncItem {
  return {
    name,
    kind: "skill",
    source: REGISTRY,
    path: name,
    disposition,
    digests: {},
    detail: undefined,
  } as unknown as SyncItem;
}

function scanOf(items: SyncItem[], locked: readonly string[] = []): Scan {
  return {
    items,
    local: [],
    undeclared: [],
    publisher: new Map(),
    pinned: {
      registries: {},
      artifacts: Object.fromEntries(locked.map((name) => [name, { name }])),
    },
    acquired: [],
  } as unknown as Scan;
}

const scan = vi.hoisted(() => vi.fn());
const mutateRemote = vi.hoisted(() => vi.fn());
const applyLocal = vi.hoisted(() => vi.fn());
const partialMutation = vi.hoisted(() => vi.fn());

vi.mock("#core/lease/lease.ts", () => ({
  withLease: (_roots: unknown, _options: unknown, run: () => Promise<unknown>) => run(),
}));
vi.mock("./scan.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./scan.ts")>()),
  scan,
}));
vi.mock("./remote.ts", () => ({ mutateRemote, partialMutation }));
vi.mock("./local.ts", () => ({ applyLocal }));
const load = vi.hoisted(() => vi.fn());
vi.mock("#engine/scope/load.ts", () => ({ load }));
vi.mock("#accounts/credentials.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#accounts/credentials.ts")>()),
  credentialsForManifest: async () => ({}),
}));
vi.mock("#accounts/registry.ts", () => ({
  readRootManifest: async () => ({ registries: { [REGISTRY]: { location: ENDPOINT } } }),
  resolveRegistry: async () => ({
    location: ENDPOINT,
    source: { location: ENDPOINT, adapter: "acme" },
  }),
}));
vi.mock("#core/adapter/connect.ts", () => ({
  connectSource: async () => ({
    adapter: { id: "acme", displayName: "Acme" },
    handle: {
      publish: async () => ({}),
      close: async () => {},
    },
  }),
}));

const hooks = { event: () => {}, item: () => {} };

beforeEach(() => {
  vi.clearAllMocks();
  load.mockResolvedValue(loaded);
  applyLocal.mockResolvedValue({ changed: 0, notices: [] });
});

function namesPassedToApply(): string[] {
  const call = applyLocal.mock.calls.at(-1);
  if (call === undefined) throw new Error("applyLocal was not called");
  return [...(call[0] as { names: ReadonlySet<string> }).names].sort();
}

test("rebases on the lock as it is inside the lease, not as it was outside", async () => {
  // A concurrent run settled `alpha` while this one was still classifying.
  const settled = { ...loaded, lock: { registries: {}, artifacts: { alpha: { name: "alpha" } } } };
  load.mockResolvedValueOnce(loaded).mockResolvedValue(settled);
  scan
    .mockResolvedValueOnce(scanOf([item("alpha", "pull"), item("beta", "pull")]))
    .mockResolvedValue(scanOf([item("alpha", "synced"), item("beta", "pull")], ["alpha"]));
  mutateRemote.mockResolvedValue({
    published: new Set<string>(),
    archived: new Set<string>(),
  });

  await executeSync({
    work: job,
    account,
    mode: "sync",
    signal: new AbortController().signal,
    hooks,
  });

  // `alpha` is settled and recorded, so only `beta` is still this run's to write.
  expect(namesPassedToApply()).toEqual(["beta"]);
});

describe("a folder the registry already publishes", () => {
  let root: string;
  const { artifacts, cwd } = loaded.roots;

  test.beforeEach(async ({ tmp }) => {
    root = tmp;
    // Claiming moves only copies inside the scope.
    Object.assign(loaded.roots, { cwd: root, artifacts: join(root, ".registry", "artifacts") });
    mutateRemote.mockResolvedValue({
      published: new Set<string>(),
      archived: new Set<string>(),
    });
  });
  afterEach(async () => {
    Object.assign(loaded.roots, { cwd, artifacts });
  });

  async function folder(path: string, body: string): Promise<string> {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "SKILL.md"), body);
    return path;
  }

  async function scanWithCopy(body: string): Promise<{ scan: Scan; copy: string }> {
    const served = await folder(join(root, "served"), "same\n");
    const copy = await folder(join(root, ".claude", "skills", "hello"), body);
    const found = scanOf([item("ws/hello", "synced")], ["ws/hello"]);
    found.undeclared.push({
      name: "hello",
      kind: "skill",
      from: copy,
      target: "claude-code",
      suggestedPath: "skills/hello",
      description: undefined,
      elsewhere: [],
    });
    (found as { acquired: unknown }).acquired = [
      {
        alias: REGISTRY,
        catalog: { entries: [{ name: "hello", kind: "skill", path: "ws/hello" }] },
        placements: new Map(),
        content: async () => ({ root: served }),
        close: async () => {},
      },
    ];
    return { scan: found, copy };
  }

  const claiming = { ...job, policy: { ...job.policy, claim: "on" as const } };

  test("leaves a person's copy where it is unless claiming is asked for", async () => {
    const { scan: found, copy } = await scanWithCopy("same\n");
    scan.mockResolvedValue(found);
    const settled: unknown[] = [];
    await executeSync({
      work: job,
      account,
      mode: "sync",
      signal: new AbortController().signal,
      hooks: {
        ...hooks,
        item: (name: string, _phase: string, outcome: unknown) => settled.push([name, outcome]),
      },
    });
    await expect(stat(copy)).resolves.toBeDefined();
    await expect(stat(join(root, ".registry", "backups"))).rejects.toThrow();
    expect(settled).not.toContainEqual(["hello", expect.anything()]);
  });

  test("holds a changed copy for a person and leaves it where it is", async () => {
    const { scan: found, copy } = await scanWithCopy("edited\n");
    scan.mockResolvedValue(found);
    const settled: unknown[] = [];
    await executeSync({
      work: claiming,
      account,
      mode: "sync",
      signal: new AbortController().signal,
      hooks: {
        ...hooks,
        item: (name: string, _phase: string, outcome: unknown) => settled.push([name, outcome]),
      },
    });
    await expect(stat(copy)).resolves.toBeDefined();
    expect(settled).toContainEqual([
      "hello",
      expect.objectContaining({ outcome: "attention", disposition: "conflict" }),
    ]);
  });
});

test("stops when the reload no longer declares the registry, sending nothing", async () => {
  const dropped = { ...loaded, manifest: { registries: {} } } as unknown as Loaded;
  load.mockResolvedValueOnce(loaded).mockResolvedValue(dropped);
  scan.mockResolvedValue(scanOf([item("alpha", "pull")]));

  await expect(
    executeSync({ work: job, account, mode: "sync", signal: new AbortController().signal, hooks }),
  ).rejects.toThrow(`No registry named "${REGISTRY}"`);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(mutateRemote).not.toHaveBeenCalled();
});
