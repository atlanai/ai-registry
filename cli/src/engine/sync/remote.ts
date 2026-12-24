import { credentialFor } from "#accounts/credentials.ts";
import { readRootManifest, resolveRegistry } from "#accounts/registry.ts";
import type { PublishInput, SourceHandle, UnpublishInput } from "#adapter/index.ts";
import { bumpVersion, compareVersion, parseVersion } from "#adapter/semver.ts";
import { connectSource } from "#core/adapter/connect.ts";
import { declaredLayout } from "#core/adapter/load.ts";
import { readOnlyLayout } from "#core/adapter/read-only.ts";
import { countPast } from "#core/catalog/withheld.ts";
import type { Account } from "#core/config/model.ts";
import { AiregError, ErrorCode } from "#core/errors.ts";
import { offerFrom } from "#core/filespec/offer.ts";
import { digest } from "#core/fs/digest.ts";
import type { LockArtifact } from "#core/lock.ts";
import type { RegistrySource } from "#core/manifest/model.ts";
import { listedAt } from "#core/plan/acquire/sources.ts";
import { refuseRedirectedCopy } from "#core/store/managed-paths.ts";
import { artifactPath, copyLeaf, type Roots } from "#core/store/paths.ts";
import type { SyncOperation } from "#core/sync/policy.ts";
import { artifactKey } from "./decide.ts";
import type { Scan } from "./scan.ts";

/** What landed before the throw: an archive can land before the publish after it fails. */
export function partialMutation(error: unknown): RemoteMutationResult | undefined {
  return typeof error === "object" && error !== null ? partials.get(error) : undefined;
}

// Records what landed and reports each refusal on its artifact, then rethrows the first.
// An adapter that ignores `partial` throws instead, failing the whole batch.
export async function publishPartial(
  publish: NonNullable<SourceHandle["publish"]>,
  inputs: readonly PublishInput[],
  names: readonly string[],
  result: RemoteMutationResult,
  hooks: RemoteMutationHooks,
): Promise<void> {
  for (const [at, input] of inputs.entries()) hooks.sent?.(names[at] ?? input.name);
  const published = await publish(inputs, { partial: true });
  const refused = new Map((published.refused ?? []).map((item) => [item.index, item.error]));
  const held = new Map((published.held ?? []).map((item) => [item.index, item.reason]));
  const unchanged = new Set<number>(
    published.unchanged === true ? inputs.keys() : (published.unchangedAt ?? []),
  );
  for (const [at, input] of inputs.entries()) {
    const name = names[at] ?? input.name;
    const error = refused.get(at);
    if (error !== undefined) {
      hooks.failed?.(name, error);
      continue;
    }
    const reason = held.get(at);
    if (reason !== undefined) {
      hooks.held?.(name, reason);
      continue;
    }
    result.published.set(name, input.version);
    if (unchanged.has(at)) hooks.unchanged?.(name);
    hooks.event("published", name);
  }
  const first = published.refused?.[0]?.error;
  if (first !== undefined) throw first;
}

export interface RemoteMutationHooks {
  event(step: string, artifact?: string): void;
  /** One artifact the source refused while the rest of the batch landed. */
  failed?(artifact: string, error: unknown): void;
  /** One artifact the source already holds but does not serve yet. */
  held?(artifact: string, reason: string): void;
  /** One artifact the source already held at these bytes: recorded, though nothing was written. */
  unchanged?(artifact: string): void;
  /** One artifact about to be handed to the adapter, so a refusal can only land on what was sent. */
  sent?(artifact: string): void;
}

export interface RemoteMutationResult {
  /** Each artifact that landed, and the version it went out as. */
  published: Map<string, string | undefined>;
  /** What each installed copy held when it was read to be sent, by name. */
  sent: Map<string, string>;
  archived: Set<string>;
}

const partials = new WeakMap<object, RemoteMutationResult>();

export function readOnly(alias: string, displayName: string): AiregError {
  return new AiregError(`${alias} does not accept published artifacts.`, {
    code: ErrorCode.Usage,
    hint: `aireg can read a ${displayName} registry but cannot publish to one.`,
  });
}

export interface RemoteMutation {
  scan: Scan;
  /** The run's own scope, whose manifest declares the registry it sends to. */
  roots: Pick<Roots, "scope" | "cwd">;
  source: RegistrySource;
  account: Account;
  operations: ReadonlyMap<string, SyncOperation>;
  signal: AbortSignal;
  hooks: RemoteMutationHooks;
}

export async function mutateRemote(mutation: RemoteMutation): Promise<RemoteMutationResult> {
  const { scan, roots, source, account, operations, signal, hooks } = mutation;
  const result: RemoteMutationResult = {
    published: new Map(),
    sent: new Map(),
    archived: new Set(),
  };
  if (![...operations.values()].some((item) => item === "publish" || item === "archive")) {
    return result;
  }

  const opened = await openForMutation(roots, source, account, signal);
  const { adapter, handle } = opened;
  try {
    const staged = await stageMutations(scan, operations, hooks, account.defaultNamespace);
    result.sent = staged.sent;
    const { archiving, publishing, archivingNames, publishingNames } = staged;

    // A refused archive is reported on its artifacts and must not hold back the publishes.
    let refused =
      archiving.length === 0
        ? undefined
        : await archive(opened, account.registry, archiving, archivingNames, result, hooks);
    refused ??= staged.refused;
    if (publishing.length > 0) {
      const laidOut = readOnlyLayout(account.registry, source.config);
      if (laidOut !== undefined) throw laidOut;
      if (handle.publish === undefined) {
        throw readOnly(account.registry, adapter.displayName);
      }
      try {
        await publishPartial(handle.publish, publishing, [...publishingNames], result, hooks);
      } catch (error) {
        refused ??= error;
      }
    }
    if (refused !== undefined) throw refused;
    return result;
  } catch (error) {
    if (typeof error === "object" && error !== null) partials.set(error, result);
    throw error;
  } finally {
    await handle.close();
  }
}

interface StagedMutations {
  archiving: UnpublishInput[];
  publishing: PublishInput[];
  /** Kept apart from the result, which must describe only what landed. */
  archivingNames: Set<string>;
  publishingNames: Set<string>;
  sent: RemoteMutationResult["sent"];
  /** The first copy refused before sending, reported on its artifact while the rest go out. */
  refused: unknown;
}

/** Archives in one call; the error is returned so the publishes still go out. */
async function archive(
  { adapter, handle }: Awaited<ReturnType<typeof openForMutation>>,
  registry: string,
  archiving: StagedMutations["archiving"],
  names: Iterable<string>,
  result: RemoteMutationResult,
  hooks: RemoteMutationHooks,
): Promise<unknown> {
  if (handle.unpublish === undefined) {
    throw new AiregError(`${registry} does not archive artifacts.`, {
      code: ErrorCode.Usage,
      hint: `aireg can read a ${adapter.displayName} registry but cannot archive in one.`,
    });
  }
  const sent = [...names];
  for (const name of sent) hooks.sent?.(name);
  try {
    await handle.unpublish(archiving);
  } catch (error) {
    for (const name of sent) hooks.failed?.(name, error);
    return error;
  }
  for (const name of sent) result.archived.add(name);
  for (const name of result.archived) hooks.event("archived", name);
  return undefined;
}

async function openForMutation(
  roots: Pick<Roots, "scope" | "cwd">,
  source: RegistrySource,
  account: Account,
  signal: AbortSignal,
) {
  const manifest = await readRootManifest(roots.scope, roots.cwd);
  const resolved = await resolveRegistry(manifest, account.registry, roots.scope, roots.cwd);
  const credential = await credentialFor(
    account.registry,
    resolved.source,
    resolved.location,
    Object.keys(manifest.registries),
    signal,
  );
  return connectSource(
    {
      alias: account.registry,
      location: resolved.location,
      declared: resolved.source.location,
      adapter: resolved.source.adapter,
      config: source.config,
      layout: declaredLayout(source.config),
    },
    { signal, credential },
  );
}

async function stageMutations(
  scan: Scan,
  /** Keyed by `artifactKey`, so a choice for one kind never sends another of the same name. */
  operations: ReadonlyMap<string, SyncOperation>,
  hooks: RemoteMutationHooks,
  namespace: string | undefined,
): Promise<StagedMutations> {
  const staged: StagedMutations = {
    archiving: [],
    publishing: [],
    archivingNames: new Set<string>(),
    publishingNames: new Set<string>(),
    sent: new Map<string, string>(),
    refused: undefined,
  };

  for (const item of scan.items) {
    const next = operations.get(artifactKey(item.kind, item.name));
    const previous = scan.pinned.artifacts[item.name];
    if (next === "archive" && previous !== undefined) {
      hooks.event("archiving", item.name);
      if (previous.id !== undefined) staged.archiving.push({ id: previous.id, kind: item.kind });
      staged.archivingNames.add(item.name);
    }
    // Installed or authored alike: a policy that publishes was opted into, and
    // whether the edit may land is the registry's call, not this client's.
    if (next === "publish" && previous !== undefined) {
      await stageInstalled(scan, item, previous, hooks, staged);
    }
  }

  for (const candidate of scan.local) {
    if (operations.get(artifactKey(candidate.kind, candidate.name)) !== "publish") continue;
    hooks.event("publishing", candidate.name);
    // New local work has no row yet, so the account's own corner of the
    // registry is where it goes.
    staged.publishing.push(
      await publishInput(
        candidate.from,
        candidate.name,
        candidate.kind,
        namespace === undefined ? undefined : { id: "", name: candidate.name, namespace },
        candidate.description,
      ),
    );
    staged.publishingNames.add(candidate.name);
  }

  return staged;
}

async function stageInstalled(
  scan: Scan,
  item: Scan["items"][number],
  previous: LockArtifact,
  hooks: RemoteMutationHooks,
  staged: StagedMutations,
): Promise<void> {
  const path = artifactPath(
    scan.roots,
    previous.registry,
    previous.namespace,
    item.kind,
    copyLeaf(item.name, previous.name),
    previous.address ?? "",
  );
  try {
    refuseRedirectedCopy(item.name, path, scan.roots);
  } catch (error) {
    hooks.failed?.(item.name, error);
    staged.refused ??= error;
    return;
  }
  hooks.event("publishing", item.name);
  // Taken before the files are read, so an edit saved in between still reads as one afterwards.
  staged.sent.set(item.name, await digest(path));
  staged.publishing.push(
    await publishInput(path, item.name, item.kind, {
      id: previous.id ?? "",
      name: previous.name,
      ...(previous.namespace === undefined ? {} : { namespace: previous.namespace }),
      ...(previous.version === undefined
        ? {}
        : { version: countFrom(scan, previous, previous.version) }),
    }),
  );
  staged.publishingNames.add(item.name);
}

async function publishInput(
  path: string,
  name: string,
  kind: PublishInput["kind"],
  previous?: { id: string; name: string; namespace?: string; version?: string },
  description?: string,
): Promise<PublishInput> {
  const { input } = await offerFrom(path, {
    name: previous?.name ?? name,
    kind,
    namespace: previous?.namespace,
    version: bumpVersion(previous?.version),
    id: previous?.id,
    description,
  });
  return input;
}

function countFrom(scan: Scan, row: LockArtifact, locked: string): string {
  const acquired = scan.acquired.find((item) => item.alias === row.registry);
  const at = acquired === undefined ? undefined : listedAt(row, acquired.catalog.entries);
  const served = at === undefined ? undefined : acquired?.placements.get(at)?.version;
  const now = served === undefined ? undefined : parseVersion(served);
  const then = parseVersion(locked);
  const ahead =
    served !== undefined &&
    now !== undefined &&
    then !== undefined &&
    compareVersion(now, then) > 0;
  const from = ahead ? served : locked;
  const artifact = { name: row.name, group: row.namespace, kind: row.kind };
  return countPast(from, acquired?.catalog.newest, artifact) ?? from;
}
