import { digest } from "#core/fs/digest.ts";
import { exists } from "#core/fs/tree.ts";
import { cloneLock, type Lock, type LockArtifact } from "#core/lock.ts";
import { pinOf } from "#core/manifest/match.ts";
import { build } from "#core/plan/build/build.ts";
import type { Action, Plan } from "#core/plan/model.ts";
import { recordOf } from "#core/plan/model.ts";
import { movedPluginLinks } from "#core/plan/projection.ts";
import { survey } from "#core/plan/survey.ts";
import { artifactPath, copyLeaf } from "#core/store/paths.ts";
import { VERSION } from "#core/version.ts";
import { commit, prepareWrite } from "#engine/install/commit.ts";
import {
  type ApplyNotice,
  appliedNotices,
  recoveredNotices,
  unstagedNotices,
} from "#engine/install/notices.ts";
import { refuseBlocked, refusePlan, rewrittenNotices } from "#engine/install/refusals.ts";
import { selectTargets } from "#engine/install/targets.ts";
import type { CommonOptions } from "#engine/options.ts";
import type { Loaded } from "#engine/scope/load.ts";
import { recordServed } from "./origins.ts";
import { narrowToRelinks, relinksIn } from "./relink.ts";
import type { Scan } from "./scan.ts";
import { editedSinceNote, moved, pinnedNote, unservedNote } from "./served.ts";

export interface ApplyLocalOptions {
  loaded: Loaded;
  common: CommonOptions;
  scan: Scan;
  names: ReadonlySet<string>;
  published: ReadonlyMap<string, string | undefined>;
  /** What each published copy held when it was sent; absent, it is read as it is now. */
  sent?: ReadonlyMap<string, string>;
  /** Restages a locally edited artifact, which otherwise only warns. */
  force: boolean;
  onStep: (action: Action) => void;
}

export async function applyLocal({
  loaded,
  common,
  scan,
  names,
  published,
  sent = new Map(),
  force,
  onStep,
}: ApplyLocalOptions): Promise<{ changed: number; notices: ApplyNotice[] }> {
  const opened = new Set(scan.acquired.map((source) => source.alias));
  const moved = movedPluginLinks(loaded.lock, loaded, opened);
  const followed = await followPublished(loaded, scan, published, sent);
  const { restate, edited } = followed;
  // A publish-only run still records, or later comparisons have no base. A copy edited since it
  // was sent keeps its row and its files.
  const recording = new Set([...names, ...published.keys()].filter((name) => !edited.has(name)));
  const relinks = relinksIn(moved, recording);
  if (recording.size === 0 && relinks.size === 0 && edited.size === 0)
    return { changed: 0, notices: [] };
  // The caller holds the lease, so it covers the publish before this.
  const notices = recoveredNotices(loaded.roots, await prepareWrite(loaded));
  const targets = selectTargets(loaded.manifest, loaded.targetTable, common);
  const plan = build(
    loaded.manifest,
    scan.pinned,
    scan.acquired,
    await survey(scan.pinned, loaded.roots),
    {
      roots: loaded.roots,
      env: loaded.env,
      targets,
      targetTable: loaded.targetTable,
      force,
      restate,
      copy: false,
      cliVersion: VERSION,
    },
  );
  refusePlan(plan, scan.acquired, loaded.lock);
  recordServed(recordOf(plan), scan, recording);
  // The lock as it stands, not as scanned: a folder step's rows from this run must not be reclaimed.
  const narrowed = narrowToRelinks(
    mergePlan(plan, loaded.lock, new Set([...recording, ...relinks])),
    relinks,
  );
  await recordSentDigests(
    recordOf(narrowed),
    scan,
    [...published.keys()].filter((name) => !restate.has(name)),
    sent,
  );
  await refuseBlocked(narrowed);
  const result = await commit({ loaded, plan: narrowed, acquired: scan.acquired, targets, onStep });
  for (const { name, message, hint } of plan.warnings) {
    // A published row's own note says why its copy stayed; the plan only saw an edit.
    if (name !== undefined && (!recording.has(name) || published.has(name))) continue;
    notices.push({ message, ...(hint === undefined ? {} : { hint }) });
  }
  notices.push(...followed.notices, ...rewrittenNotices(plan));
  notices.push(
    ...appliedNotices(loaded.roots, result, loaded.targetTable),
    ...unstagedNotices(result.unstaged),
  );
  return {
    changed: Object.values(result.performed).reduce((sum, count) => sum + count, 0),
    notices,
  };
}

/**
 * As `aireg publish` does: a row served at the sent version is restated from it, unless its copy
 * was edited since, and one pinned or not served yet is reported. A folder of yours keeps its row.
 */
async function followPublished(
  loaded: Loaded,
  scan: Scan,
  published: ReadonlyMap<string, string | undefined>,
  sent: ReadonlyMap<string, string>,
): Promise<{ restate: Set<string>; edited: Set<string>; notices: ApplyNotice[] }> {
  const restate = new Set<string>();
  const edited = new Set<string>();
  const notices: ApplyNotice[] = [];
  for (const [name, version] of published) {
    const entry = loaded.lock.artifacts[name];
    if (entry === undefined || entry.origin !== undefined) continue;
    const pinned = pinOf(loaded.manifest, entry);
    if (pinned !== undefined) notices.push({ message: pinnedNote(name, pinned, version) });
    else if (moved(scan, entry, version)) {
      const held = sent.get(name);
      const now = held === undefined ? undefined : await copyDigest(scan, name, entry);
      if (now === undefined || now === held) {
        restate.add(name);
        continue;
      }
      edited.add(name);
      notices.push({ message: editedSinceNote(name) });
    } else notices.push({ message: unservedNote(scan, entry, name, version).message });
  }
  return { restate, edited, notices };
}

/** Records what was sent, not what is on disk by now, so an edit saved meanwhile is still sent. */
async function recordSentDigests(
  lock: Lock,
  scan: Scan,
  published: Iterable<string>,
  sent: ReadonlyMap<string, string>,
): Promise<void> {
  for (const name of published) {
    const entry = lock.artifacts[name];
    if (entry === undefined) continue;
    const now = await copyDigest(scan, name, entry);
    if (now !== undefined) entry.digest = sent.get(name) ?? now;
  }
}

/** What an installed copy holds now; undefined when it is gone. */
async function copyDigest(
  scan: Scan,
  name: string,
  entry: LockArtifact,
): Promise<string | undefined> {
  const copy = artifactPath(
    scan.roots,
    entry.registry,
    entry.namespace,
    entry.kind,
    copyLeaf(name, entry.name),
    entry.address ?? "",
  );
  return (await exists(copy)) ? digest(copy) : undefined;
}

function mergePlan(plan: Plan, previous: Lock, names: ReadonlySet<string>): Plan {
  const generated = recordOf(plan);
  const next = cloneLock(previous);
  for (const name of names) {
    const artifact = generated.artifacts[name];
    // Absent from the fresh plan means nothing asks for it any more.
    if (artifact === undefined) delete next.artifacts[name];
    else next.artifacts[name] = artifact;
  }
  for (const [alias, source] of Object.entries(generated.registries)) {
    if (Object.values(next.artifacts).some((artifact) => artifact.registry === alias)) {
      next.registries[alias] = source;
    }
  }
  for (const alias of Object.keys(next.registries)) {
    if (!Object.values(next.artifacts).some((artifact) => artifact.registry === alias)) {
      delete next.registries[alias];
    }
  }
  return {
    actions: plan.actions
      .filter((action) => action.kind !== "record" && names.has(action.name))
      .concat({ kind: "record", lock: next }),
    unchanged: plan.unchanged.filter((name) => names.has(name)),
    warnings: plan.warnings,
    incompatible: plan.incompatible,
    rewritten: plan.rewritten,
    clashes: plan.clashes,
    renamed: plan.renamed,
    neededBy: plan.neededBy,
    pruned: plan.pruned.filter((name) => names.has(name)),
    unresolved: plan.unresolved,
    conflicts: plan.conflicts,
    withheld: plan.withheld.filter((item) => names.has(item.name)),
    unlisted: plan.unlisted.filter((item) => names.has(item.name)),
    untrusted: plan.untrusted,
  };
}
