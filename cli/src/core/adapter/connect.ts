import { extname } from "node:path";
import { artifactDir } from "#adapter/filespec/names.ts";
import {
  AdapterError,
  type Artifact,
  type Credential,
  type Envelope,
  type EnvelopeMetadata,
  type FileDescriptor,
  isSafePath,
  type RegistryIdentity,
  type ResolveOptions,
  type SourceAdapter,
  type SourceContext,
  type SourceHandle,
  type Want,
} from "#adapter/index.ts";
import { isLayoutId, type LayoutId } from "#adapter/layouts/ids.ts";
import { collidingPaths } from "#adapter/paths.ts";
import { isDigest, isVersion } from "#adapter/spec/ref.ts";
import { ENVELOPE_API_VERSION } from "#adapter/spec/types.ts";
import { quoted, sanitizeName, sanitizeText } from "#adapter/text.ts";
import type { Catalog, Entry } from "#core/catalog/catalog.ts";
import { emptyCatalog, finalize, merge } from "#core/catalog/catalog.ts";
import { newestFrom, withheldFrom } from "#core/catalog/withheld.ts";
import { engineFromUnknown } from "#core/engines.ts";
import { bindAdapter } from "#core/hook/bind.ts";
import { aKind, KIND_SPECS } from "#core/kinds.ts";
import { withLease } from "#core/lease/lease.ts";
import { currentRun } from "#core/run/attribution.ts";
import { adapterCacheDir, ensureHome } from "#core/store/paths.ts";
import { userAgent } from "#core/user-agent.ts";
import { type SourceConfig, sourceKey } from "./identity.ts";
import { adapterFor, limitsFor } from "./load.ts";

export interface DeclaredSource {
  alias: string;
  location: string;
  adapter: string | undefined;
  config: SourceConfig;
  /**
   * What the manifest says, where that differs from `location`. The key is taken
   * from this, so a committed lock records the same identity on every machine.
   */
  declared?: string | undefined;
  layout?: string | undefined;
}

/** What the host does for an adapter: a cache folder and one writer per key, across processes. */
export function hostServices(
  id: string,
): Pick<SourceContext, "limits" | "cacheDir" | "exclusive" | "userAgent" | "run"> {
  const attribution = currentRun();
  return {
    limits: limitsFor(id),
    userAgent: userAgent(),
    ...(attribution === undefined ? {} : { run: attribution }),
    cacheDir: () => {
      ensureHome();
      return adapterCacheDir(id);
    },
    exclusive: (key, run) => withLease({ scope: "user", lock: key }, { wait: true }, run),
  };
}

export interface ConnectOptions {
  /** From `credentialFor`, which sends one only to the source it belongs to. */
  credential?: Credential | undefined;
  signal?: AbortSignal | undefined;
  onBytes?: ((count: number) => void) | undefined;
  /** The scope's targets for the run, for an adapter whose listing depends on them. */
  targets?: readonly string[] | undefined;
}

export interface ConnectedSource {
  adapter: SourceAdapter;
  handle: SourceHandle;
  key: string;
}

export async function connectSource(
  spec: DeclaredSource,
  options: ConnectOptions = {},
): Promise<ConnectedSource> {
  const adapter = await adapterFor(spec.location, spec.adapter, spec.layout);
  const key = sourceKey(spec.declared ?? spec.location, spec.config);
  const handle = await bindAdapter(adapter, spec.alias).connect({
    source: { registry: spec.alias, location: spec.location, config: spec.config, key },
    credential: options.credential,
    signal: options.signal ?? new AbortController().signal,
    onBytes: options.onBytes ?? (() => {}),
    // A copy, so an adapter cannot reorder the manifest aireg writes back.
    ...(options.targets === undefined ? {} : { targets: [...options.targets] }),
    ...hostServices(adapter.id),
  });
  return { adapter, handle, key };
}

interface Listed {
  path: string;
  artifact: Artifact;
  leftOut?: readonly string[];
}

export interface Listing {
  catalog: Catalog;
  listed: Listed[];
  sourceRevision: string | undefined;
  registry: RegistryIdentity | undefined;
  layout: LayoutId | undefined;
}

export async function resolveArtifacts(
  source: ConnectedSource,
  want: readonly Want[],
  options?: ResolveOptions,
): Promise<Listing> {
  const { adapter, handle } = source;
  const resolution = await handle.resolve(want, options);

  const catalog = emptyCatalog(adapter.id);
  const entries: Entry[] = [];
  const listed: Listed[] = [];
  const taken = new Map<string, Artifact>();

  for (const [index, artifact] of resolution.artifacts.entries())
    checkArtifact(adapter, artifact, index);

  for (const listedAs of resolution.artifacts) {
    const { name, description } = listedAs.envelope.metadata;
    const served = asServed(listedAs);
    const artifact = served?.artifact ?? listedAs;
    const path = served === undefined ? undefined : entryPath(artifact);
    if (path === undefined) {
      catalog.warnings.push(
        `${quoted(name)} is ${aKind(artifact.kind)}, which is one file, but ${artifact.files.length} were published and none is its entry file.`,
      );
      continue;
    }

    // Sanitized names can collide; keep the first result deterministically.
    const owner = taken.get(path);
    if (owner !== undefined) {
      const held = owner.envelope.metadata.name;
      catalog.warnings.push(
        `${quoted(name)} (${quoted(artifact.id)}) and ${quoted(held)} (${quoted(owner.id)}) are both ` +
          `addressed as ${path}; keeping ${quoted(held)}.`,
      );
      continue;
    }
    taken.set(path, artifact);

    entries.push({
      name: sanitizeName(name),
      kind: artifact.kind,
      path,
      group: artifact.group === undefined ? undefined : sanitizeName(artifact.group),
      description: description === undefined ? undefined : sanitizeText(description),
      engine: engineFromUnknown(artifact.engines),
      from: { file: adapter.id, pointer: artifact.id },
    });
    listed.push({
      path,
      artifact,
      ...(served?.leftOut === undefined ? {} : { leftOut: served.leftOut }),
    });
  }

  merge(catalog, adapter.id, entries);
  const withheld = withheldFrom(resolution.withheld);
  if (withheld.length > 0) catalog.withheld = withheld;
  if (resolution.complete === true) catalog.complete = true;
  const newest = newestFrom(resolution.newest);
  if (newest.length > 0) catalog.newest = newest;
  const said = Array.isArray(resolution.warnings) ? resolution.warnings : [];
  catalog.warnings.push(...said.flatMap((warning) => line(warning) ?? []));
  const layout = typeof resolution.layout === "string" && isLayoutId(resolution.layout);
  return {
    catalog: finalize(catalog),
    listed,
    sourceRevision: adapter.capabilities.pinsSource ? resolution.sourceRevision : undefined,
    registry: identity(resolution.registry),
    layout: layout ? resolution.layout : undefined,
  };
}

/** Checked once here rather than by each adapter; a backend that lies is named in the failure. */
function checkArtifact(adapter: SourceAdapter, artifact: Artifact, index: number): void {
  const envelope: Envelope | undefined = artifact.envelope;
  const metadata: EnvelopeMetadata | undefined = envelope?.metadata;
  const name = typeof metadata?.name === "string" ? metadata.name : "";
  const where = name === "" ? `Artifact ${index}` : `Artifact ${quoted(name)}`;
  // Annotated so the compiler knows a failing check does not fall through.
  const fail: Fail = (message) => {
    const title = `${where} ${message}.`;
    throw new AdapterError(adapter.id, "invalid", title, {
      artifact: name,
      problem: { code: "SPEC_INVALID", title },
    });
  };

  if (typeof artifact.id !== "string" || artifact.id === "") fail("has no id");
  if (!adapter.artifactKinds.includes(artifact.kind)) {
    fail(`is a ${artifact.kind}, which ${adapter.displayName} does not serve`);
  }
  if (envelope === undefined || metadata === undefined) fail("has no file list");
  if (envelope.apiVersion !== ENVELOPE_API_VERSION) {
    fail(`has a file list in format ${quoted(envelope.apiVersion)}, not ${ENVELOPE_API_VERSION}`);
  }
  if (typeof envelope.kind !== "string" || envelope.kind === "")
    fail("has no kind in its file list");
  if (name === "") fail("has no name");
  if (!Array.isArray(envelope.files) || envelope.files.length === 0) fail("describes no files");
  if (!Array.isArray(artifact.files) || artifact.files.length === 0) fail("publishes no files");
  const { version } = artifact;
  if (version !== undefined && (typeof version !== "string" || !isVersion(version))) {
    fail(`is served at ${quoted(String(version))}, which is not a version`);
  }

  checkFiles(envelope, artifact, fail);
}

/**
 * Both directions, so neither an undescribed file nor an unreachable descriptor
 * surfaces halfway through a fetch.
 */
function checkFiles(envelope: Envelope, artifact: Artifact, fail: Fail): void {
  const described = new Map<string, FileDescriptor>();
  for (const descriptor of envelope.files) {
    if (!isSafePath(descriptor.path)) {
      fail(`describes an unusable file path: ${descriptor.path}`);
    }
    if (!isDigest(descriptor.digest)) {
      fail(
        `describes ${descriptor.path} with "${descriptor.digest}", which is not a sha256 digest`,
      );
    }
    if (!Number.isSafeInteger(descriptor.size) || descriptor.size < 0) {
      fail(`describes ${descriptor.path} with a size of ${descriptor.size}`);
    }
    described.set(descriptor.path, descriptor);
  }
  const clash = collidingPaths([...described.keys()]);
  if (clash !== undefined) {
    fail(`describes ${quoted(clash[0])} and ${quoted(clash[1])}, which are one file on most disks`);
  }

  const published = new Set<string>();
  for (const file of artifact.files) {
    if (!isSafePath(file.path)) fail(`publishes an unusable file path: ${file.path}`);
    if (typeof file.locator !== "string" || file.locator === "") {
      fail(`publishes ${file.path} with no locator`);
    }
    if (!described.has(file.path)) fail(`publishes ${file.path}, which it does not describe`);
    published.add(file.path);
  }
  for (const path of described.keys()) {
    if (!published.has(path)) fail(`describes ${path}, which it does not publish`);
  }
}

type Fail = (message: string) => never;

function asServed(artifact: Artifact): { artifact: Artifact; leftOut?: string[] } | undefined {
  const spec = KIND_SPECS[artifact.kind];
  if (spec.shape !== "file" || artifact.files.length <= 1) return { artifact };
  const entry = (spec.served ?? [])
    .map((name) => artifact.files.find((file) => file.path === name))
    .find((file) => file !== undefined);
  if (entry === undefined) return undefined;
  const leftOut = artifact.files.filter((file) => file !== entry).map((file) => file.path);
  return { artifact: { ...artifact, files: [entry] }, leftOut: leftOut.sort() };
}

/**
 * The address the file spec gives this artifact inside its registry, which is
 * where its bytes sit in the mirror. File-shaped entries keep the extension.
 */
function entryPath(artifact: Artifact): string | undefined {
  // A plugin is its own namespace; anything else is filed under the one it
  // belongs to, and an artifact with neither is filed under its own name.
  const namespace = sanitizeName(
    artifact.kind === "plugin"
      ? artifact.envelope.metadata.name
      : (artifact.group ?? artifact.envelope.metadata.namespace ?? artifact.envelope.metadata.name),
  );
  const name = sanitizeName(artifact.envelope.metadata.name);
  const address = artifactDir(namespace, artifact.kind, name);
  if (KIND_SPECS[artifact.kind].shape === "directory") return address;

  const only = artifact.files.length === 1 ? artifact.files[0] : undefined;
  return only === undefined ? undefined : `${address}${extname(only.path)}`;
}

/** Text from an adapter, one line, without escapes; anything else is dropped. */
function line(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? sanitizeText(value) : undefined;
}

/** Only what could be a name or a label; a backend's other fields are not read. */
function identity(raw: RegistryIdentity | undefined): RegistryIdentity | undefined {
  if (raw === undefined || typeof raw.name !== "string" || raw.name.trim() === "") return undefined;
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() !== "" ? sanitizeText(value) : undefined;
  const slug = text(raw.slug);
  const description = text(raw.description);
  return {
    name: sanitizeText(raw.name),
    ...(slug === undefined ? {} : { slug }),
    ...(description === undefined ? {} : { description }),
  };
}
