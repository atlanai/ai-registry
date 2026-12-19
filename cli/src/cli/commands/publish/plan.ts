import type { PublishRelationship, Want } from "#adapter/index.ts";
import { BUMPS, type Bump } from "#adapter/semver.ts";
import { type Interaction, interactive } from "#cli/prompt/interaction.ts";
import { canceled } from "#cli/prompt/model.ts";
import { select } from "#cli/prompt/select.ts";
import { AiregError } from "#core/errors.ts";
import { posixRelative } from "#core/fs/path.ts";
import type { Export, RegistrySource } from "#core/manifest/model.ts";
import { dependsOnFor } from "#engine/publish/exports.ts";
import { type Planned, type Published, plan, readPublished } from "#engine/publish/target.ts";
import type { Work } from "#engine/publish/work.ts";
import type { Loaded } from "#engine/scope/load.ts";
import type { PublishProblem } from "./result.ts";
import type { Sending } from "./review.ts";

type EdgesFor = (
  work: Work,
  target: { registry: string; namespace: string },
  published: Published,
  planned: (path: string) => Promise<Planned | undefined>,
) => Promise<PublishRelationship[] | undefined>;

interface PlanAllOptions {
  where: Map<Work, { registry: string; namespace: string }>;
  open: (alias: string) => Promise<Published>;
  bump: Bump | undefined;
  /** The version `--to` named, which no bump moves. */
  exact: string | undefined;
  force: boolean;
  edgesFor: EdgesFor | undefined;
  /** When set, collects per-artifact validation failures instead of stopping at the first one. */
  collectProblems?: { cwd: string } | undefined;
}

export interface PlannedResult {
  planned: Sending;
  problems: PublishProblem[];
}

type PlanEntry = { ok: true; entry: Sending[number] } | { ok: false; problem: PublishProblem };

export async function planAll(
  step: Interaction,
  works: readonly Work[],
  options: PlanAllOptions,
): Promise<PlannedResult | undefined> {
  const { where, open, bump, exact, force, edgesFor, collectProblems } = options;
  const at = async (how: Bump): Promise<PlannedResult> => {
    const pending = new Map<Work, Promise<PlanEntry>>();
    for (const work of works) {
      const target = where.get(work) as { registry: string; namespace: string };
      const planned = async (path: string) => {
        const other = works.find(
          (each) =>
            each.path === path &&
            where.get(each)?.registry === target.registry &&
            where.get(each)?.namespace === target.namespace,
        );
        const resolved = other === undefined ? undefined : await pending.get(other);
        return resolved?.ok === true ? resolved.entry.item : undefined;
      };
      const next = async (): Promise<PlanEntry> => {
        try {
          const published = await open(target.registry);
          const edges = await edgesFor?.(work, target, published, planned);
          const item = await plan({
            work,
            published,
            namespace: target.namespace,
            bump: how,
            exact,
            force,
            relationships: edges,
          });
          return { ok: true, entry: { alias: target.registry, item } };
        } catch (error) {
          if (collectProblems === undefined || !(error instanceof AiregError)) throw error;
          return {
            ok: false,
            problem: toProblem(work, target.namespace, error, collectProblems.cwd),
          };
        }
      };
      pending.set(work, next());
    }
    const entries = await Promise.all(pending.values());
    const planned: Sending = [];
    const problems: PublishProblem[] = [];
    for (const entry of entries) {
      if (entry.ok) planned.push(entry.entry);
      else problems.push(entry.problem);
    }
    return { planned, problems };
  };
  const result = await at(bump ?? "patch");
  const moved = needsBumpChoice(result.planned.map(({ item }) => item));
  if (bump !== undefined || exact !== undefined || !moved || !interactive(step)) return result;
  const picked = await select<Bump>(
    {
      message: "How big a change is this?",
      style: step.printer.errStyle,
      initial: "patch",
      options: BUMPS.map((value) => ({ value, label: value })),
    },
    step.io,
  );
  return canceled(picked) ? undefined : at(picked);
}

function toProblem(work: Work, namespace: string, error: AiregError, cwd: string): PublishProblem {
  const shown = posixRelative(cwd, work.path) || ".";
  const hint = error.hint?.replaceAll(work.path, shown);
  return {
    artifact: `${namespace}/${work.name}`,
    kind: work.kind,
    path: shown,
    message: error.message,
    ...(hint === undefined ? {} : { hint }),
    exitCode: error.exitCode,
  };
}

function needsBumpChoice(items: readonly Planned[]): boolean {
  return items.some(
    (item) => item.from !== undefined && !item.same && item.work.exported?.version === undefined,
  );
}

export function edgesOf(
  loaded: Loaded,
  found: ReadonlyMap<string, Export> | undefined,
  known: Record<string, RegistrySource>,
  left: ReadonlySet<string>,
): EdgesFor | undefined {
  if (found === undefined) return undefined;
  return async (work, target, published, planned) =>
    work.exported === undefined
      ? undefined
      : dependsOnFor(work, {
          base: loaded.roots.base,
          left,
          manifest: loaded.manifest,
          lock: loaded.lock,
          known,
          target,
          published,
          planned,
        });
}

export function opener(
  known: Readonly<Record<string, RegistrySource>>,
  cwd: string,
  cloneCommand: (alias: string) => string,
  wants: ReadonlyMap<string, readonly Want[]>,
) {
  const opened = new Map<string, Published>();
  const open = async (alias: string): Promise<Published> => {
    const cached = opened.get(alias);
    if (cached !== undefined) return cached;
    const declared = known[alias] as RegistrySource;
    const read = await readPublished({
      alias,
      declared,
      aliases: Object.keys(known),
      cwd,
      want: wants.get(alias) ?? [],
      how: cloneCommand(alias),
    });
    opened.set(alias, read);
    return read;
  };
  const close = () => Promise.all([...opened.values()].map((entry) => entry.source.handle.close()));
  return { open, close };
}
