import { join } from "node:path";
import { CONCURRENCY, limiter } from "#adapter/concurrency.ts";
import { messageOf } from "#adapter/errors.ts";
import { DEFAULT_BLOB_URL, readRegistry } from "#adapter/filespec/documents.ts";
import { rootReader } from "#adapter/filespec/folder.ts";
import {
  ARTIFACTS_DIR,
  INDEX_DOCUMENT,
  isArtifactName,
  isDeviceName,
  isKindSegment,
  isNamespace,
  REGISTRY_DOCUMENT,
} from "#adapter/filespec/names.ts";
import { isRemote } from "#adapter/filespec/resolve.ts";
import { isSafePath } from "#adapter/paths.ts";
import { isVersion } from "#adapter/spec/ref.ts";
import { quoted } from "#adapter/text.ts";
import { type VersionFolder, versionFolders } from "#core/filespec/indexer.ts";
import { kindsOf, manifestProblems } from "#core/filespec/kind-manifests.ts";
import { subdirectories } from "#core/fs/tree.ts";
import { baseDiff, droppedReleases, releasedChanges } from "./base.ts";
import { catalogProblems } from "./catalog.ts";
import { folderProblems, newestFolders } from "./folders.ts";
import { jsonAt, type Problem, readDocument } from "./read.ts";
import { shapeProblems } from "./shape.ts";

export interface Validated {
  name: string;
  namespaces: number;
  artifacts: number;
  versions: number;
  problems: Problem[];
}

export async function validateRoot(
  root: string,
  options: { base?: string | undefined } = {},
): Promise<Validated> {
  const problems: Problem[] = [];
  const { name, blobUrl, url } = await registryOf(root, problems);
  const index = await jsonAt(root, INDEX_DOCUMENT, problems);
  if (index === undefined && !problems.some((p) => p.path === INDEX_DOCUMENT)) {
    problems.push({ path: INDEX_DOCUMENT, message: "is missing", fix: "aireg registry index" });
  }
  if (index !== undefined) {
    for (const message of shapeProblems("index", index)) {
      problems.push({ path: INDEX_DOCUMENT, message });
    }
  }

  await layout(root, problems);
  const kinds = await kindsOf(root);
  problems.push(...(await manifestProblems(root)));
  const diff = options.base === undefined ? undefined : await baseDiff(root, options.base);
  const released = diff === undefined ? new Map() : await releasedChanges(diff);
  if (diff !== undefined) problems.push(...(await droppedReleases(root, diff)));
  const folders = await versionFolders(root);
  const held = new Set(
    folders.map((folder) => `${folder.namespace}/${folder.kind}/${folder.name}@${folder.version}`),
  );
  const newest = newestFolders(folders);
  const artifacts = new Set<string>();
  const namespaces = new Set<string>();
  const listings = new Map<string, Map<string, unknown>>();
  let stale = false;

  const checked = await eachFolder(folders, (folder) =>
    folderProblems(root, folder, {
      kinds,
      held,
      released,
      listings,
      blobUrl,
      restoreFrom: diff?.ref ?? "HEAD",
      newest,
      url,
    }),
  );
  for (const [at, folder] of folders.entries()) {
    namespaces.add(folder.namespace);
    artifacts.add(`${folder.namespace}/${folder.kind}/${folder.name}`);
    const result = checked[at] as Checked;
    if ("error" in result) throw result.error;
    problems.push(...result.problems);
    if (result.stale) stale = true;
  }

  const listedIn = new Set(
    (
      ((index as { entries?: unknown } | undefined)?.entries ?? []) as {
        namespace?: string;
        kind?: string;
        name?: string;
      }[]
    ).map((entry) => `${entry.namespace}/${entry.kind}/${entry.name}`),
  );
  for (const artifact of artifacts) if (!listedIn.has(artifact)) stale = true;
  problems.push(...(await catalogProblems(root, held, index)));
  if (stale) {
    problems.push({ path: INDEX_DOCUMENT, message: "is out of date", fix: "aireg registry index" });
  }

  return {
    name,
    namespaces: namespaces.size,
    artifacts: artifacts.size,
    versions: folders.length,
    problems,
  };
}

/** What the rest of the checks need from `registry.json`, defaulted where it will not read. */
async function registryOf(
  root: string,
  problems: Problem[],
): Promise<{ name: string; blobUrl: string; url: string | undefined }> {
  try {
    const registry = await readRegistry(rootReader(root));
    if (!registry.capabilities.includes("files")) {
      problems.push({ path: REGISTRY_DOCUMENT, message: 'capabilities must include "files"' });
    }
    // Section 11: a relative template resolves against the root, so it must stay inside it.
    const { blobUrl } = registry;
    if (!isRemote(blobUrl) && !isSafePath(blobUrl.replaceAll("{digest}", "0"))) {
      problems.push({ path: REGISTRY_DOCUMENT, message: "blob_url must stay inside the registry" });
    }
    // Read again as written, since the reader defaults what is missing.
    for (const message of shapeProblems("registry", await readDocument(root, REGISTRY_DOCUMENT))) {
      problems.push({ path: REGISTRY_DOCUMENT, message });
    }
    return { name: registry.slug ?? registry.name, blobUrl, url: registry.url };
  } catch (error) {
    problems.push({ path: REGISTRY_DOCUMENT, message: messageOf(error) });
    return { name: "registry", blobUrl: DEFAULT_BLOB_URL, url: undefined };
  }
}

type Checked = Awaited<ReturnType<typeof folderProblems>> | { error: unknown };

/**
 * Artifacts are checked at the same time, each one's versions in order, so its `versions.json`
 * is read once. A failure is thrown in folder order, as a check one at a time would throw it.
 */
async function eachFolder(
  folders: readonly VersionFolder[],
  check: (folder: VersionFolder) => ReturnType<typeof folderProblems>,
): Promise<Checked[]> {
  const byArtifact = new Map<string, number[]>();
  for (const [at, folder] of folders.entries()) {
    const key = `${folder.namespace}/${folder.kind}/${folder.name}`;
    const ats = byArtifact.get(key);
    if (ats === undefined) byArtifact.set(key, [at]);
    else ats.push(at);
  }
  const checked: Checked[] = [];
  const bounded = limiter(CONCURRENCY);
  await Promise.all(
    [...byArtifact.values()].map((ats) =>
      bounded(async () => {
        for (const at of ats) {
          try {
            checked[at] = await check(folders[at] as VersionFolder);
          } catch (error) {
            checked[at] = { error };
            return;
          }
        }
      }),
    ),
  );
  return checked;
}

/** Every folder under `artifacts/` the path grammar refuses, named at the level it breaks. */
async function layout(root: string, problems: Problem[]): Promise<void> {
  const levels: [(value: string) => boolean, string][] = [
    [isNamespace, "a namespace"],
    [isKindSegment, "a kind"],
    [isArtifactName, "a name: lowercase letters, digits and hyphens"],
    [isVersion, "a version"],
  ];
  async function visit(dir: string, rel: string, depth: number): Promise<void> {
    const level = levels[depth];
    if (level === undefined) return;
    for (const child of await subdirectories(dir)) {
      const at = `${rel}/${child}`;
      if (isDeviceName(child)) {
        problems.push({ path: at, message: `${quoted(child)} is a device name on Windows` });
        continue;
      }
      if (!level[0](child)) {
        problems.push({ path: at, message: `${quoted(child)} is not ${level[1]}` });
        continue;
      }
      await visit(join(dir, child), at, depth + 1);
    }
  }
  await visit(join(root, ARTIFACTS_DIR), ARTIFACTS_DIR, 0);
}
