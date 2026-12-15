import type { ArtifactKind } from "#adapter/kinds.ts";
import type { Lock } from "#core/lock.ts";
import type { Roots } from "#core/store/paths.ts";
import type { Targets } from "#core/target/contract.ts";
import { readTargets } from "#core/target/placement.ts";
import { type Candidate, candidates } from "./adopt.ts";

type Yours = Pick<Candidate, "kind" | "name">;

/** Every folder of yours in the targets a run reads, found as sync finds them. */
export async function foldersOfYours(
  roots: Roots,
  targetTable: Targets,
  targets: readonly string[],
  lock: Lock,
): Promise<Yours[]> {
  const found = await candidates(roots, targetTable, readTargets(targets, targetTable), lock);
  return [...found.local, ...found.undeclared];
}

/**
 * Whether a registry's artifact gives way to a folder of yours with its name: installing it would
 * add a second copy. A locked row is yours to keep in step, and the link guard keeps the folder anyway.
 */
export function yielding(
  yours: readonly Yours[],
  lock: Pick<Lock, "artifacts">,
): (kind: ArtifactKind, name: string) => boolean {
  const names = new Set(yours.map((item) => `${item.kind}:${item.name}`));
  return (kind, name) =>
    lock.artifacts[name] === undefined && names.has(`${kind}:${bareName(name)}`);
}

/** Plugin-qualified names arrive as `plugin:skill`; the folder is named for the skill. */
function bareName(name: string): string {
  const leaf = name.slice(name.lastIndexOf("/") + 1);
  return leaf.slice(leaf.lastIndexOf(":") + 1);
}
