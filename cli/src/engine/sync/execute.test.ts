import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type { PublishInput } from "#adapter/index.ts";
import type { Account } from "#core/config/model.ts";
import type { SyncItem } from "#core/sync/model.ts";
import type { Loaded } from "#engine/scope/load.ts";
import { test } from "#test/kit/fixtures.ts";
import { testRoot } from "#test/kit/temp.ts";
import { executeSync } from "./execute.ts";
import { RunScopeError } from "./narrow.ts";
import type { RemoteMutationHooks } from "./remote.ts";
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
// Named after where it was released for, so a test can see where each one went.
const releaseCredentials = vi.hoisted(() =>
  vi.fn(
    async (
      registries: Record<string, { location: string }>,
      _cwd: string,
      _signal?: AbortSignal,
      only: readonly string[] = Object.keys(registries),
    ) =>
      Object.fromEntries(
        Object.entries(registries)
          .filter(([alias]) => only.includes(alias))
          .map(([alias, { location }]) => [
            alias,
            { type: "bearer", accessToken: `released for ${location}` },
          ]),
      ),
  ),
);
vi.mock("#accounts/credentials.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#accounts/credentials.ts")>()),
  credentialsForManifest: releaseCredentials,
}));
const offered = vi.hoisted(() => [] as PublishInput[]);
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
      publish: async (changes: readonly PublishInput[]) => {
        offered.push(...changes);
        return {};
      },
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

test("applies what the first scan classified when nothing was published", async () => {
  // `beta` is already locked, so agreeing with the registry leaves nothing to do.
  scan.mockResolvedValue(scanOf([item("alpha", "pull"), item("beta", "synced")], ["beta"]));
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

  expect(namesPassedToApply()).toEqual(["alpha"]);
});

test("reports what the apply did to a person's files as a run warning", async () => {
  scan.mockResolvedValue(scanOf([item("alpha", "pull")]));
  mutateRemote.mockResolvedValue({ published: new Set<string>(), archived: new Set<string>() });
  const moved = { message: "Moved your folder .claude/skills/alpha to .registry/backups/alpha." };
  applyLocal.mockResolvedValueOnce({ changed: 1, notices: [moved] });
  const event = vi.fn();

  await executeSync({
    work: job,
    account,
    mode: "sync",
    signal: new AbortController().signal,
    hooks: {
      ...hooks,
      event,
    },
  });

  expect(event).toHaveBeenCalledWith("run.warning", "applying", undefined, moved);
});

test("closes every source each scan opened once the run ends, even when it fails", async () => {
  const opened: ReturnType<typeof vi.fn>[] = [];
  const scanWithSource = (items: SyncItem[]) => {
    const close = vi.fn(async () => {});
    opened.push(close);
    return { ...scanOf(items), acquired: [{ alias: REGISTRY, close }] } as unknown as Scan;
  };
  scan.mockImplementation(async () => scanWithSource([item("alpha", "pull")]));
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
  expect(opened).toHaveLength(1);
  for (const close of opened) expect(close).toHaveBeenCalledTimes(1);

  opened.length = 0;
  applyLocal.mockRejectedValueOnce(new Error("disk full"));
  await expect(
    executeSync({ work: job, account, mode: "sync", signal: new AbortController().signal, hooks }),
  ).rejects.toThrow("disk full");
  expect(opened).toHaveLength(1);
  for (const close of opened) expect(close).toHaveBeenCalledTimes(1);
});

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

test("applies what it reported though the registry answers differently a moment later", async () => {
  // Nothing else wrote the scope, yet a second read would no longer serve `fresh` and
  // would still serve `gone`.
  scan
    .mockResolvedValueOnce(scanOf([item("fresh", "pull"), item("gone", "pull-delete")]))
    .mockResolvedValue(scanOf([item("gone", "synced")], ["gone"]));
  mutateRemote.mockResolvedValue({ published: new Set<string>(), archived: new Set<string>() });

  const result = await executeSync({
    work: job,
    account,
    mode: "sync",
    signal: new AbortController().signal,
    hooks,
  });

  expect(namesPassedToApply()).toEqual(["fresh", "gone"]);
  expect(result.counts.changed).toBe(2);
  expect(scan).toHaveBeenCalledTimes(1);
});

test("counts nothing changed for an item another writer settled while the run waited", async () => {
  const settled = { ...loaded, lock: { registries: {}, artifacts: { alpha: { name: "alpha" } } } };
  load.mockResolvedValueOnce(loaded).mockResolvedValue(settled);
  scan
    .mockResolvedValueOnce(scanOf([item("alpha", "pull"), item("beta", "pull")]))
    .mockResolvedValue(scanOf([item("alpha", "synced"), item("beta", "pull")], ["alpha"]));
  mutateRemote.mockResolvedValue({ published: new Set<string>(), archived: new Set<string>() });

  const result = await executeSync({
    work: job,
    account,
    mode: "sync",
    signal: new AbortController().signal,
    hooks,
  });

  expect(namesPassedToApply()).toEqual(["beta"]);
  expect(result.counts.changed).toBe(1);
});

test("records an artifact that agrees with the registry but is locked nowhere", async () => {
  // After adopt-then-publish the bytes match, but the lock must still learn the artifact exists.
  scan.mockResolvedValue(scanOf([item("beta", "synced")]));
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

  expect(namesPassedToApply()).toEqual(["beta"]);
});

test("records a newer upstream identity when its bytes already match the copy", async () => {
  // The registry serves the published bytes under a new version; the lock names the old one.
  const found = scanOf([item("beta", "synced")]);
  found.pinned.artifacts.beta = { name: "beta", content: "sha256:old" } as never;
  found.acquired.push({
    alias: REGISTRY,
    placements: new Map([["beta", { id: "beta", name: "beta", contentId: "sha256:new" }]]),
    close: async () => {},
  } as never);
  scan.mockResolvedValue(found);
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

  expect(namesPassedToApply()).toEqual(["beta"]);
});

test("applies the re-scan's classification, not the stale one, after a publish", async () => {
  scan
    .mockResolvedValueOnce(
      scanOf([item("alpha", "publish"), item("beta", "synced")], ["alpha", "beta"]),
    )
    .mockResolvedValue(scanOf([item("alpha", "synced"), item("beta", "pull")], ["alpha"]));
  mutateRemote.mockResolvedValue({
    published: new Set(["alpha"]),
    archived: new Set<string>(),
  });

  await executeSync({
    work: job,
    account,
    mode: "sync",
    signal: new AbortController().signal,
    hooks,
  });

  // "alpha" was published; "beta" comes only from the scan taken after it.
  expect(namesPassedToApply()).toEqual(["alpha", "beta"]);
});

test("applies classified pulls when a publish is refused", async () => {
  scan.mockResolvedValue({
    ...scanOf([item("alpha", "pull")]),
    local: [{ name: "e2e-local", kind: "skill", from: "/tmp/e2e-local" }],
  });
  mutateRemote.mockRejectedValue(new Error("HTTP 422"));

  await expect(
    executeSync({ work: job, account, mode: "sync", signal: new AbortController().signal, hooks }),
  ).rejects.toThrow("HTTP 422");

  expect(namesPassedToApply()).toEqual(["alpha"]);
});

test("re-scans when an archive landed and the publish after it failed", async () => {
  scan
    .mockResolvedValueOnce(scanOf([item("alpha", "publish"), item("beta", "synced")], ["alpha"]))
    .mockResolvedValueOnce(scanOf([item("alpha", "publish"), item("beta", "synced")], ["alpha"]))
    .mockResolvedValue(scanOf([item("beta", "pull")]));
  const refused = new Error("HTTP 422");
  mutateRemote.mockRejectedValue(refused);
  partialMutation.mockImplementation((error: unknown) =>
    error === refused ? { published: new Set<string>(), archived: new Set(["alpha"]) } : undefined,
  );

  await expect(
    executeSync({ work: job, account, mode: "sync", signal: new AbortController().signal, hooks }),
  ).rejects.toThrow("HTTP 422");

  // "beta" comes only from the scan taken after the archive changed the remote.
  expect(namesPassedToApply()).toEqual(["beta"]);
});

test("carries the adapter's refusal detail onto the item event, and no data otherwise", async () => {
  const unavailable = {
    ...item("alpha", "unavailable"),
    detail: "alpha is not served by this registry",
    failure: { code: "adapter_not_found", retryable: false },
  } as unknown as SyncItem;
  scan.mockResolvedValue(scanOf([unavailable, item("beta", "pull")]));
  mutateRemote.mockResolvedValue({
    published: new Set<string>(),
    archived: new Set<string>(),
  });
  partialMutation.mockReturnValue(undefined);

  const seen: Array<{ artifact: string; settled: unknown; data: unknown }> = [];
  const capturing = {
    ...hooks,
    item: (artifact: string, _phase: string, settled: unknown, data?: unknown) => {
      seen.push({ artifact, settled, data });
    },
  };

  await executeSync({
    work: job,
    account,
    mode: "sync",
    signal: new AbortController().signal,
    hooks: capturing,
  });

  const alpha = seen.find((entry) => entry.artifact === "alpha");
  expect(alpha?.data).toEqual({ detail: "alpha is not served by this registry" });
  expect(alpha?.settled).toMatchObject({ outcome: "failed", errorCode: "adapter_not_found" });
  const beta = seen.filter((entry) => entry.artifact === "beta");
  expect(beta).not.toEqual([]);
  expect(beta.every((entry) => entry.data === undefined)).toBe(true);
});

test("a publish the catalog has not listed yet stays changed, not attention", async () => {
  scan
    .mockResolvedValueOnce(scanOf([item("alpha", "publish")], ["alpha"]))
    .mockResolvedValueOnce(scanOf([item("alpha", "publish")], ["alpha"]))
    .mockResolvedValue(scanOf([]));
  mutateRemote.mockResolvedValue({
    published: new Set(["alpha"]),
    archived: new Set<string>(),
  });

  const result = await executeSync({
    work: job,
    account,
    mode: "sync",
    signal: new AbortController().signal,
    hooks,
  });

  expect(result.state).toBe("succeeded");
  expect(result.counts.attention).toBe(0);
  expect(namesPassedToApply()).toEqual(["alpha"]);
});

// A job that keeps sending what the source already holds would otherwise never back off.
describe("a publish the source wrote nothing for", () => {
  const sending = (answer: (hooks: RemoteMutationHooks) => void, published: string[]) => {
    scan
      .mockResolvedValueOnce(scanOf([item("alpha", "publish")], ["alpha"]))
      .mockResolvedValueOnce(scanOf([item("alpha", "publish")], ["alpha"]))
      .mockResolvedValue(scanOf([]));
    mutateRemote.mockImplementation(async ({ hooks: sent }: { hooks: RemoteMutationHooks }) => {
      sent.sent?.("alpha");
      answer(sent);
      return { published: new Map(published.map((name) => [name, "1.0.0"])), archived: new Set() };
    });
    return executeSync({
      work: job,
      account,
      mode: "sync",
      signal: new AbortController().signal,
      hooks,
    });
  };

  test("counts as unchanged when the source already held these bytes", async () => {
    const result = await sending((sent) => sent.unchanged?.("alpha"), ["alpha"]);

    expect(result.state).toBe("succeeded");
    expect(result.counts).toMatchObject({ changed: 0, skipped: 1 });
    // Still recorded, so the lock agrees with what the source serves.
    expect(namesPassedToApply()).toEqual(["alpha"]);
  });

  test("counts as attention, not changed, while the source holds it for review", async () => {
    const result = await sending((sent) => sent.held?.("alpha", "in review"), []);

    expect(result.state).toBe("attention");
    expect(result.counts).toMatchObject({ changed: 0, attention: 1 });
  });
});

test("refuses a ref that reaches nothing instead of reporting an empty success", async () => {
  scan.mockResolvedValue(scanOf([item("alpha", "pull")]));

  await expect(
    executeSync({
      work: job,
      account,
      mode: "sync",
      refs: [`${REGISTRY}/sales/skill/absent`],
      signal: new AbortController().signal,
      hooks,
    }),
  ).rejects.toThrow(RunScopeError);

  expect(applyLocal).not.toHaveBeenCalled();
});

test("a run narrowed to one kind publishes nothing of another kind with the same name", async ({
  tmp,
}) => {
  const skill = join(tmp, "skills", "lint");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "---\nname: lint\ndescription: Lints.\n---\n");
  const agent = join(tmp, "agents", "lint.md");
  await mkdir(join(tmp, "agents"), { recursive: true });
  await writeFile(agent, "---\nname: lint\ndescription: Lints too.\n---\n");
  scan.mockResolvedValue({
    ...scanOf([]),
    local: [
      { name: "lint", kind: "agent", from: agent },
      { name: "lint", kind: "skill", from: skill },
    ],
  });
  const remote = await vi.importActual<typeof import("./remote.ts")>("./remote.ts");
  mutateRemote.mockImplementationOnce(remote.mutateRemote);
  offered.length = 0;
  const reported: Array<{ artifact: string; kind: unknown }> = [];
  const capturing = {
    ...hooks,
    item: (artifact: string, _phase: string, settled: { kind?: unknown }) => {
      reported.push({ artifact, kind: settled.kind });
    },
  };

  await executeSync({
    work: job,
    account: { ...account, defaultNamespace: "engineering" },
    mode: "sync",
    refs: [`${REGISTRY}/engineering/skill/lint`],
    signal: new AbortController().signal,
    hooks: capturing,
  });

  expect(offered.map(({ name, kind }) => ({ name, kind }))).toEqual([
    { name: "lint", kind: "skill" },
  ]);
  expect(reported).toEqual([{ artifact: "lint", kind: "skill" }]);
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

  test("moves an identical copy aside and links the registry's in its place", async () => {
    const { scan: found, copy } = await scanWithCopy("same\n");
    scan.mockResolvedValue(found);
    await executeSync({
      work: claiming,
      account,
      mode: "sync",
      signal: new AbortController().signal,
      hooks,
    });
    await expect(stat(copy)).rejects.toThrow();
    const stamps = await readdir(join(root, ".registry", "backups"));
    expect(stamps).toHaveLength(1);
    await expect(
      stat(join(root, ".registry", "backups", stamps[0] ?? "", "claude-code", "skills", "hello")),
    ).resolves.toBeDefined();
    expect(namesPassedToApply()).toEqual(["ws/hello"]);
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

  test("moves nothing on a publish-only run, which pulls nothing into its place", async () => {
    const { scan: found, copy } = await scanWithCopy("same\n");
    scan.mockResolvedValue(found);
    await executeSync({
      work: claiming,
      account,
      mode: "publish",
      signal: new AbortController().signal,
      hooks,
    });
    await expect(stat(copy)).resolves.toBeDefined();
  });

  test("moves nothing when the job only reports pulls", async () => {
    const { scan: found, copy } = await scanWithCopy("same\n");
    scan.mockResolvedValue(found);
    await executeSync({
      work: { ...claiming, policy: { ...claiming.policy, pull: "report" } },
      account,
      mode: "sync",
      signal: new AbortController().signal,
      hooks,
    });
    await expect(stat(copy)).resolves.toBeDefined();
  });
});

const ELSEWHERE = "https://elsewhere.test/";

function moved(): Loaded {
  const registries = { [REGISTRY]: { location: ELSEWHERE, adapter: "acme", config: {} } };
  return { ...loaded, manifest: { registries } } as unknown as Loaded;
}

test("releases the token again for where the registry is declared after a reload", async () => {
  load.mockResolvedValueOnce(loaded).mockResolvedValue(moved());
  scan.mockResolvedValue(scanOf([item("alpha", "pull")]));
  mutateRemote.mockResolvedValue({ published: new Set<string>(), archived: new Set<string>() });

  await executeSync({
    work: job,
    account,
    mode: "sync",
    signal: new AbortController().signal,
    hooks,
  });

  const sent = scan.mock.calls.map(([scanned, , options]) => ({
    at: (scanned as Loaded).manifest.registries[REGISTRY]?.location,
    token: options.credentials?.[REGISTRY]?.accessToken,
  }));
  expect(sent).toEqual([
    { at: ENDPOINT, token: `released for ${ENDPOINT}` },
    { at: ELSEWHERE, token: `released for ${ELSEWHERE}` },
  ]);
  expect(mutateRemote.mock.calls[0]?.[0]?.source).toMatchObject({ location: ELSEWHERE });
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

test("checks every declared registry for a shared token when it releases a sync's", async () => {
  const other = { location: ELSEWHERE, adapter: "acme", config: {} };
  const registries = { ...loaded.manifest.registries, other };
  load.mockResolvedValue({ ...loaded, manifest: { registries } } as unknown as Loaded);
  scan.mockResolvedValue(scanOf([item("alpha", "pull")]));
  mutateRemote.mockResolvedValue({ published: new Set<string>(), archived: new Set<string>() });

  await executeSync({
    work: job,
    account,
    mode: "sync",
    signal: new AbortController().signal,
    hooks,
  });

  expect(Object.keys(releaseCredentials.mock.calls[0]?.[0] ?? {})).toEqual([REGISTRY, "other"]);
});
