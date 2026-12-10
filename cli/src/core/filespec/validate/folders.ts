import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { messageOf } from "#adapter/errors.ts";
import { isRecord } from "#adapter/fields.ts";
import { hashRegular } from "#adapter/files.ts";
import { readJson } from "#adapter/filespec/documents.ts";
import { rootReader } from "#adapter/filespec/folder.ts";
import { ENVELOPE, versionDir } from "#adapter/filespec/names.ts";
import { isRemote, locatorOf } from "#adapter/filespec/resolve.ts";
import { contentDigest, type Envelope } from "#adapter/index.ts";
import { MCP_SERVER_ENTRY } from "#adapter/kinds.ts";
import { collidingPaths, isSafePath } from "#adapter/paths.ts";
import { compareVersion, parseVersion } from "#adapter/semver.ts";
import { isVersion } from "#adapter/spec/ref.ts";
import { list, quoted } from "#adapter/text.ts";
import { listed, type versionFolders } from "#core/filespec/indexer.ts";
import {
  fileProblems,
  type KindManifest,
  type kindsOf,
  listedModelsProblem,
  parseDocument,
  SPEC_TEXT,
  schemaFiles,
  specOf,
  specParseProblem,
} from "#core/filespec/kind-manifests.ts";
import { serverVersion } from "#core/filespec/mcp-server.ts";
import { check } from "#core/filespec/schema.ts";
import { authored, refusal } from "#core/fs/tree.ts";
import { type Problem, textAt, unparsed } from "./read.ts";
import { shapeProblems } from "./shape.ts";

/** What `<kind> init` could not fill in, and an author has not yet. */
const PLACEHOLDER = "TODO";

/** The files its kind needs, fields, placeholders and name; `publish` asks before sending. */
export function versionProblems(
  manifest: KindManifest,
  at: { kind: string; name: string; version?: string },
  present: ReadonlySet<string>,
  contents: ReadonlyMap<string, string>,
): string[] {
  const problems = fileProblems(manifest, present);
  const documents = documentProblems(manifest, contents);
  problems.push(...documents);
  const spec = specOf(manifest, contents, at.name);
  if (spec === undefined) {
    // fileProblems already reports a missing server.json.
    const missing = manifest.title === "mcp_server" && !present.has(MCP_SERVER_ENTRY);
    if (documents.length > 0 || missing) return problems;
    const why =
      specParseProblem(manifest, contents) ?? "has no front matter to read its fields from";
    return [...problems, why];
  }
  problems.push(...check(manifest, spec), ...fractionProblems(spec));
  // A spec lifted from a validated file copies its fields, so the file's placeholders are reported instead.
  const lifted = schemaFiles(manifest).length > 0;
  for (const field of lifted ? [] : placeholders(spec))
    problems.push(`\`${field}\` is still ${PLACEHOLDER}`);
  if (typeof spec.name === "string" && spec.name !== at.name) {
    problems.push(`is named ${quoted(spec.name)} in its front matter but sits in ${at.name}/`);
  }
  // Section 3.4: an MCP server with a semantic version is published at that version.
  const own = serverVersion(manifest, contents);
  if (at.version !== undefined && own !== undefined && isVersion(own) && own !== at.version) {
    problems.push(`${MCP_SERVER_ENTRY} is version ${own} but sits in ${at.version}/`);
  }
  return problems;
}

/**
 * Section 4.2: an envelope holds whole numbers only, so that every canonicalizer agrees on its
 * digest. Said here with the field, where the indexer could only refuse the whole envelope.
 */
export function fractionProblems(value: unknown, at = ""): string[] {
  if (typeof value === "number") {
    return Number.isSafeInteger(value)
      ? []
      : [`\`${at}\` is ${value}, and an envelope takes whole numbers only: write it as a string`];
  }
  if (!isRecord(value) && !Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    fractionProblems(item, at === "" ? key : `${at}.${key}`),
  );
}

/** Each file its manifest gives a `schema`, parsed and checked against it, named in every problem. */
export function documentProblems(
  manifest: KindManifest,
  files: ReadonlyMap<string, string>,
): string[] {
  return schemaFiles(manifest).flatMap(({ path, schema }) => {
    const text = files.get(path);
    if (text === undefined) return [];
    let document: unknown;
    try {
      document = parseDocument(path, text);
    } catch (error) {
      return [`${path} does not parse: ${messageOf(error)}`];
    }
    const listed = listedModelsProblem(manifest, document);
    const problems = listed === undefined ? check(schema, document, "the document") : [listed];
    for (const field of placeholders(document))
      problems.push(`\`${field}\` is still ${PLACEHOLDER}`);
    return problems.map((problem) => `${path}: ${problem}`);
  });
}

function placeholders(value: unknown, at = ""): string[] {
  if (value === PLACEHOLDER) return [at];
  // A kind's document, such as a semantic model, holds its fields in lists too.
  if (!isRecord(value) && !Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    placeholders(item, at === "" ? key : `${at}.${key}`),
  );
}

/** The newest version folder of each artifact, by SemVer precedence. */
export function newestFolders(folders: readonly Folder[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const folder of folders) {
    const key = artifactOf(folder);
    const held = found.get(key);
    const [next, kept] = [parseVersion(folder.version), parseVersion(held ?? "")];
    if (kept === undefined || (next !== undefined && compareVersion(next, kept) > 0)) {
      found.set(key, folder.version);
    }
  }
  return found;
}

function artifactOf(folder: Folder): string {
  return `${folder.namespace}/${folder.kind}/${folder.name}`;
}

/** One version folder's problems, and whether the index no longer lists it. */
export async function folderProblems(
  root: string,
  folder: Folder,
  context: FolderContext,
): Promise<{ problems: Problem[]; stale: boolean }> {
  const { kinds, held, released, listings, blobUrl } = context;
  const problems: Problem[] = [];
  const manifest: KindManifest | undefined = kinds[folder.kind];
  const where = folder.at;
  if (manifest === undefined) {
    problems.push({
      path: where,
      message: `${quoted(folder.kind)} is not a kind this registry holds, which are ${list(Object.keys(kinds))}`,
    });
    return { problems, stale: false };
  }

  const { files, irregular } = await authored(join(root, ...where.split(posix.sep)));
  for (const entry of irregular) {
    problems.push({ path: `${where}/${entry.path}`, message: refusal(entry) });
  }
  const records = files.filter((record) => record.path !== ENVELOPE);
  const present = new Set(records.map((record) => record.path));
  const contents = new Map<string, string>();
  for (const path of present) {
    if (SPEC_TEXT.test(path)) contents.set(path, (await textAt(root, `${where}/${path}`)) ?? "");
  }
  for (const message of versionProblems(manifest, folder, present, contents)) {
    problems.push({ path: where, message });
  }
  const envelope = await envelopeAt(root, where);
  const readable = "document" in envelope ? envelope.document : undefined;
  const copy = liftedDrift(readable, manifest, contents, folder.name);
  if (copy !== undefined) problems.push({ path: `${where}/${ENVELOPE}`, message: copy });
  for (const to of dependsOn(readable)) {
    if (!held.has(to)) {
      problems.push({
        path: where,
        message: `depends on ${to}, which this registry does not hold`,
      });
    }
  }

  problems.push(...unwritable(where, readable));
  problems.push(...(await edgeProblems(root, folder, readable, context)));

  const releasedHere = released.get(where);
  if (releasedHere !== undefined) {
    for (const path of releasedHere) {
      problems.push({
        path,
        message: `changed since ${folder.version} was released`,
        fix: moveEdit(folder, context),
      });
    }
  }

  const pinned = await listed(root, folder, listings);
  if (!pinned.has(folder.version)) return { problems, stale: true };
  // Indexing writes an unlisted version's envelope from its folder, so only a listed one is held to it.
  problems.push(...headerProblems(folder, readable));
  if (releasedHere !== undefined) return { problems, stale: false };
  // Released: the envelope must still describe exactly the bytes it was released with.
  const drift = await drifted(root, where, envelope, blobUrl, present, pinned.get(folder.version));
  if (drift?.blobOf !== undefined) {
    problems.push({
      path: drift.path,
      message: `${drift.message}, but ${folder.name} ${folder.version} keeps ${drift.blobOf} there`,
      fix: "restore the blob, or point blob_url in registry.json at where it is",
    });
  } else if (drift !== undefined) {
    problems.push({
      path: drift.path,
      message: `${drift.message} since ${folder.version} was released`,
      fix: moveEdit(folder, context),
    });
  }
  return { problems, stale: false };
}

// Read once per folder for every check below; only the drift check reports a read that failed.
type EnvelopeRead = { document: unknown } | { error: unknown };

async function envelopeAt(root: string, at: string): Promise<EnvelopeRead> {
  try {
    return { document: await readJson(rootReader(root), `${at}/${ENVELOPE}`) };
  } catch (error) {
    return { error };
  }
}

/**
 * A spec lifted from a validated file must say what the file says, or a client reading the
 * envelope would see something other than what was checked.
 */
function liftedDrift(
  envelope: unknown,
  manifest: KindManifest,
  contents: ReadonlyMap<string, string>,
  name: string,
): string | undefined {
  if (schemaFiles(manifest).length === 0) return undefined;
  if (!isRecord(envelope) || envelope.spec === undefined) return undefined;
  const expected = specOf(manifest, contents, name);
  if (expected === undefined || isDeepStrictEqual(envelope.spec, expected)) return undefined;
  return "has a `spec` that its files do not give; run `aireg registry index` to write it again";
}

type Folder = Awaited<ReturnType<typeof versionFolders>>[number];

interface FolderContext {
  kinds: Awaited<ReturnType<typeof kindsOf>>;
  held: ReadonlySet<string>;
  released: ReadonlyMap<string, string[]>;
  listings: Map<string, Map<string, unknown>>;
  blobUrl: string;
  /** Where a release's own files come back from: the base, or the last commit. */
  restoreFrom: string;
  /** Each artifact's newest version folder, the one a bump copies. */
  newest: ReadonlyMap<string, string>;
  /** This root's own `registry.json` `url`, which a `derived_from` edge may name. */
  url: string | undefined;
}

// The drift check reports an envelope that will not read.
function dependsOn(envelope: unknown): string[] {
  const edges = isRecord(envelope) ? envelope.relationships : undefined;
  if (!Array.isArray(edges)) return [];
  return edges.flatMap((edge) => {
    const { rel_type: type, to } = (edge ?? {}) as { rel_type?: unknown; to?: unknown };
    return type === "depends_on" && typeof to === "string" ? [to] : [];
  });
}

/** Section 3.4: the envelope's shape, and a header that names the folder it sits in. */
function headerProblems(folder: Folder, envelope: unknown): Problem[] {
  // The drift check reports an envelope that is missing or will not read.
  if (envelope === undefined) return [];
  const at = `${folder.at}/${ENVELOPE}`;
  const problems = shapeProblems("artifact", envelope).map((message) => ({ path: at, message }));
  if (!isRecord(envelope)) return problems;
  const metadata = isRecord(envelope.metadata) ? envelope.metadata : {};
  const header: [string, unknown, string][] = [
    ["kind", envelope.kind, folder.kind],
    ["metadata.namespace", metadata.namespace, folder.namespace],
    ["metadata.name", metadata.name, folder.name],
    ["metadata.version", metadata.version, folder.version],
  ];
  for (const [field, value, path] of header) {
    // The schema already says a missing one is required.
    if (value === undefined || value === path) continue;
    problems.push({
      path: at,
      message: `${field} is ${String(value)}, but its folder says ${path}`,
    });
  }
  return problems;
}

/** Section 3.4.1: at most one source, of the version's own kind, and pinned where it is held. */
async function edgeProblems(
  root: string,
  folder: Folder,
  envelope: unknown,
  context: Pick<FolderContext, "held" | "url">,
): Promise<Problem[]> {
  const edges =
    isRecord(envelope) && Array.isArray(envelope.relationships) ? envelope.relationships : [];
  const records = edges.filter(isRecord);
  const messages: string[] = [];
  const sources = records.filter((edge) => edge.rel_type === "derived_from").length;
  if (sources > 1) {
    messages.push(`has ${sources} derived_from edges, and a version has at most one source`);
  }
  for (const edge of records)
    messages.push(...(await edgeProblem(root, folder.kind, edge, context)));
  return messages.map((message) => ({ path: folder.at, message }));
}

async function edgeProblem(
  root: string,
  kind: string,
  edge: Record<string, unknown>,
  { held, url }: Pick<FolderContext, "held" | "url">,
): Promise<string[]> {
  const { rel_type: type, to, registry_url: source, digest } = edge;
  if (type !== "derived_from") {
    // A reader that predates these fields would resolve the edge here and check no digest.
    return ["registry_url", "digest"]
      .filter((field) => edge[field] !== undefined)
      .map(
        (field) => `has a ${String(type)} edge with ${field}, which only a derived_from edge takes`,
      );
  }
  // The schema reports a `to` that is not a ref.
  if (typeof to !== "string") return [];
  const problems: string[] = [];
  if (to.split("/")[1] !== kind) {
    problems.push(`is derived from ${to}, which is not of kind ${kind}`);
  }
  if (source !== undefined && digest === undefined) {
    problems.push(`is derived from ${to} at a registry_url, so its edge needs the source's digest`);
  }
  // A registry_url equal to this root's own url names this root.
  if (source !== undefined && source !== url) return problems;
  if (typeof digest !== "string" || !held.has(to)) return problems;
  const actual = await contentDigestOf(root, to);
  if (actual !== undefined && actual !== digest) {
    problems.push(`is derived from ${to}, whose content digest is ${actual}, not ${digest}`);
  }
  return problems;
}

/** The content digest of a version this root holds, by its ref; its own checks report a bad one. */
async function contentDigestOf(root: string, ref: string): Promise<string | undefined> {
  const [path = "", version = ""] = ref.split("@");
  const [namespace = "", kind = "", name = ""] = path.split("/");
  const at = `${versionDir(namespace, kind, name, version)}/${ENVELOPE}`;
  const envelope = await readJson(rootReader(root), at).catch(() => undefined);
  if (!isRecord(envelope) || !isRecord(envelope.metadata)) return undefined;
  try {
    return contentDigest(envelope as unknown as Envelope);
  } catch {
    return undefined;
  }
}

/** Described paths no client writes, by the grammar every reader enforces. */
function unwritable(at: string, envelope: unknown): Problem[] {
  const files = isRecord(envelope) && Array.isArray(envelope.files) ? envelope.files : [];
  const paths = files.flatMap((file) =>
    isRecord(file) && typeof file.path === "string" ? [file.path] : [],
  );
  const where = `${at}/${ENVELOPE}`;
  const problems: Problem[] = paths
    .filter((path) => !isSafePath(path))
    .map((path) => ({
      path: where,
      message: `describes ${quoted(path)}, which is not a path inside the artifact`,
    }));
  const clash = collidingPaths(paths);
  if (clash !== undefined) {
    problems.push({
      path: where,
      message: `describes ${quoted(clash[0])} and ${quoted(clash[1])}, which are one file on most disks`,
    });
  }
  return problems;
}

/**
 * A release is never edited: the edit goes into the next version and the release comes back
 * as it was. A bump copies the newest folder, so only that one carries the edit across.
 */
function moveEdit(folder: Folder, context: Pick<FolderContext, "restoreFrom" | "newest">): string {
  const bump = `aireg ${folder.kind} bump ${folder.name} --namespace ${folder.namespace}`;
  const restore = `git checkout ${context.restoreFrom} -- ${folder.at}`;
  return context.newest.get(artifactOf(folder)) === folder.version
    ? `${bump} && ${restore} && aireg registry index`
    : `${restore}, then make the change in a new version: ${bump}`;
}

/** A file the blob store holds is named by its blob, since the version folder never held it. */
async function drifted(
  root: string,
  at: string,
  read: EnvelopeRead,
  blobUrl: string,
  present: ReadonlySet<string>,
  pinned: unknown,
): Promise<{ path: string; message: string; blobOf?: string } | undefined> {
  if ("error" in read && unparsed(read.error)) {
    return { path: `${at}/${ENVELOPE}`, message: "is not valid JSON" };
  }
  const raw = "document" in read ? read.document : undefined;
  if (raw === undefined) return { path: `${at}/${ENVELOPE}`, message: "is missing" };
  // Released as an object with metadata, so JSON of any other shape is an edit.
  if (!isRecord(raw) || !isRecord(raw.metadata)) {
    return { path: `${at}/${ENVELOPE}`, message: "was edited" };
  }
  const envelope = raw as unknown as Envelope;
  if (
    envelope.metadata?.digest !== contentDigest(envelope) ||
    envelope.metadata.digest !== pinned
  ) {
    return { path: `${at}/${ENVELOPE}`, message: "was edited" };
  }
  const described = new Set<string>();
  for (const file of envelope.files ?? []) {
    described.add(file.path);
    const locator = locatorOf(file, at, blobUrl);
    // A blob on another host is verified by whoever fetches it.
    if (isRemote(locator)) continue;
    const blob = locator.startsWith(`${at}/`) ? {} : { blobOf: file.path };
    // Streamed, so a large asset is hashed without holding it, and a read
    // that fails for another reason is never reported as a missing file.
    const read = await hashed(root, locator);
    if ("problem" in read) return { path: locator, message: read.problem, ...blob };
    if (read.digest !== file.digest || read.size !== file.size) {
      return { path: locator, message: "changed", ...blob };
    }
  }
  const added = [...present].find((path) => !described.has(path));
  return added === undefined ? undefined : { path: `${at}/${added}`, message: "was added" };
}

async function hashed(
  root: string,
  path: string,
): Promise<{ digest: string; size: number } | { problem: string }> {
  try {
    const read = await hashRegular(root, path);
    if (read.kind === "missing") return { problem: "is missing" };
    if (read.kind === "refused") return { problem: read.reason };
    return read;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { problem: "is missing" };
    return { problem: code === undefined ? "could not be read" : `could not be read (${code})` };
  }
}
