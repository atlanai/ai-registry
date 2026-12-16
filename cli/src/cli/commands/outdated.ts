import { credentialFor } from "#accounts/credentials.ts";
import { messageOf } from "#adapter/errors.ts";
import { contentDigest, type ResolveOptions, type Want } from "#adapter/index.ts";
import type { OutdatedArtifact, OutdatedResult } from "#cli/commands/outdated/result.ts";
import { OUTDATED_COMMAND } from "#cli/commands/outdated/spec.ts";
import { noArguments, parse } from "#cli/options/parse.ts";
import { watchedFrom } from "#cli/render/installed.ts";
import { connectSource, resolveArtifacts } from "#core/adapter/connect.ts";
import { declaredLayout } from "#core/adapter/load.ts";
import { expandLocation } from "#core/adapter/location.ts";
import type { Entry } from "#core/catalog/catalog.ts";
import { type Withheld, withheldAt, withheldMessage } from "#core/catalog/withheld.ts";
import { olderThan } from "#core/engines.ts";
import { ExitCode } from "#core/errors.ts";
import type { Lock, LockArtifact } from "#core/lock.ts";
import { pinOf } from "#core/manifest/match.ts";
import type { Manifest } from "#core/manifest/model.ts";
import { recordedAdapter } from "#core/plan/acquire/acquire.ts";
import { type Request, wanted } from "#core/plan/acquire/request.ts";
import { listedAt } from "#core/plan/acquire/sources.ts";
import { excluded } from "#core/plan/select.ts";
import type { Ref } from "#core/ref.ts";
import { type Scope, scopeFlag, scopeName } from "#core/store/paths.ts";
import { foldersOfYours, yielding } from "#core/sync/yours.ts";
import type { Targets } from "#core/target/contract.ts";
import { abbreviate, type Printer, sentence } from "#core/term/printer.ts";
import { table } from "#core/term/table.ts";
import { selectTargets } from "#engine/install/targets.ts";
import { shownNames } from "#engine/installed-names.ts";
import type { CommonOptions } from "#engine/options.ts";
import { load } from "#engine/scope/load.ts";
import { defineCommand } from "./define.ts";

interface Head {
  /** By address: an id carries its version, so it never matches across a bump. */
  byAddress: Map<string, Upstream>;
  entries: readonly Entry[];
  /** What the registry reached but would not serve by status, such as a blocked version. */
  withheld: readonly Withheld[];
  why: string | undefined;
}

interface Upstream {
  contentId: string | undefined;
  version: string | undefined;
  name: string;
  namespace: string | undefined;
}

interface Checked {
  artifact: OutdatedArtifact;
  withheld?: Withheld | undefined;
}

interface Found {
  scope: Scope;
  lock: Lock;
  rows: OutdatedArtifact[];
  /** Rows the registry withholds every version of, by installed name. */
  withheld: Map<string, Withheld>;
}

export const { run } = defineCommand({
  spec: OUTDATED_COMMAND,
  parse(argv): CommonOptions {
    const { positionals, common } = parse(argv, OUTDATED_COMMAND);
    noArguments(positionals, "outdated");
    return common;
  },
  async run(common, context): Promise<Found> {
    const { roots, manifest, targetTable, lock } = await load(common, context.cwd, "user");

    // Each registry is read on its own and catches its own failure, so they are read
    // together: the command takes as long as the slowest registry, not their sum.
    const aliases = new Set(Object.values(lock.artifacts).map((entry) => entry.registry));
    const heads = new Map(
      await Promise.all(
        [...aliases].map(
          async (alias) => [alias, await head(alias, manifest, lock, roots.base)] as const,
        ),
      ),
    );

    const rows: OutdatedArtifact[] = [];
    const withheld = new Map<string, Withheld>();
    for (const name of Object.keys(lock.artifacts).sort()) {
      const entry = lock.artifacts[name] as LockArtifact;
      const checked = row(
        name,
        entry,
        heads.get(entry.registry) ?? {
          byAddress: new Map(),
          entries: [],
          withheld: [],
          why: "its registry could not be read",
        },
        pinOf(manifest, entry),
        targetTable,
      );
      rows.push(checked.artifact);
      if (checked.withheld !== undefined) withheld.set(name, checked.withheld);
    }
    const targets = selectTargets(manifest, targetTable, common);
    const yours = await foldersOfYours(roots, targetTable, targets, lock);
    rows.push(...additions(manifest, lock, heads, yielding(yours, lock)));

    if (rows.some((entry) => (entry.moved && entry.pinned === undefined) || entry.unchecked)) {
      context.exit = ExitCode.Changed;
    }
    return { scope: roots.scope, lock, rows, withheld };
  },
  data: ({ scope, rows }): OutdatedResult => ({ scope, artifacts: rows }),
  text({ scope, lock, rows, withheld }, printer) {
    if (rows.length === 0) {
      printer.info(printer.style.dim(`Nothing is installed in ${scopeName(scope)}.`));
      return;
    }
    const { style } = printer;
    const shown = shownNames(lock);
    // Named like installed rows: by leaf name unless another row has it.
    const leaf = (name: string) => name.split("/").at(-1) ?? name;
    const taken = new Map<string, number>();
    for (const entry of rows) {
      const name = leaf(shown.get(entry.name) ?? entry.name);
      taken.set(name, (taken.get(name) ?? 0) + 1);
    }
    const named = (entry: OutdatedArtifact) =>
      shown.get(entry.name) ?? (taken.get(leaf(entry.name)) === 1 ? leaf(entry.name) : entry.name);
    for (const entry of rows) {
      const held = withheld.get(entry.name);
      if (entry.unpublished === true) {
        printer.info(style.dim(`${named(entry)} is not published yet.`));
      } else if (held !== undefined) {
        printer.warning(`${withheldMessage(held)}, and its registry serves no other version.`);
        printer.hint(`Run \`aireg remove ${named(entry)}${scopeFlag(scope)}\` to take it out.`);
      } else if (entry.unchecked !== undefined) {
        printer.warning(`Could not check ${named(entry)}: ${sentence(entry.unchecked)}`);
      }
    }
    // Not newer, so not listed; but `update` moves to it, as after the installed one is yanked.
    const back = rows.filter(rollsBack);
    for (const entry of back) {
      printer.warning(
        `Registry ${entry.registry} no longer serves ${named(entry)} ${entry.current}, so \`aireg update${scopeFlag(scope)}\` rolls it back to ${entry.latest}.`,
      );
    }
    const moved = rows.filter((entry) => entry.unchecked === undefined && entry.moved);
    if (moved.length === 0) {
      if (back.length === 0 && rows.every((entry) => entry.unchecked === undefined)) {
        printer.success("Everything is up to date.");
      }
      return;
    }
    printer.info(style.bold(`${moved.length} with a newer version in ${scopeName(scope)}`));
    table(
      printer,
      [
        { header: "artifact", value: (entry: OutdatedArtifact) => named(entry) },
        { header: "from", value: (entry: OutdatedArtifact) => entry.registry },
        {
          header: "current",
          value: (entry: OutdatedArtifact) => {
            const current = entry.added === true ? style.dim("new") : entry.current;
            if (entry.watched !== undefined) return `${current} ${style.cyan("watched")}`;
            return entry.pinned === undefined ? current : `${current} ${style.yellow("pinned")}`;
          },
        },
        { header: "latest", value: (entry: OutdatedArtifact) => style.green(entry.latest) },
      ],
      moved,
    );
    printer.info();
    next(printer, moved, scope);
  },
});

const withheldKey = (row: LockArtifact) => ({
  name: row.name,
  group: row.namespace,
  kind: row.kind,
});

function rollsBack(entry: OutdatedArtifact): boolean {
  return (
    entry.unchecked === undefined &&
    !entry.moved &&
    entry.added !== true &&
    entry.pinned === undefined &&
    entry.watched === undefined &&
    olderThan(entry.latest, entry.current)
  );
}

async function head(alias: string, manifest: Manifest, lock: Lock, base: string): Promise<Head> {
  const declared = manifest.registries[alias];
  if (declared === undefined) {
    return { byAddress: new Map(), entries: [], withheld: [], why: "it is no longer declared" };
  }

  const location = expandLocation(declared.location, base);
  try {
    const credential = await credentialFor(
      alias,
      declared,
      location,
      Object.keys(manifest.registries),
    );
    const open = await connectSource(
      {
        alias,
        location,
        adapter: recordedAdapter(declared, lock, alias),
        config: declared.config,
        layout: declaredLayout(declared.config),
      },
      credential === undefined ? {} : { credential },
    );
    try {
      const [want, options] = asked(wanted(manifest, alias), lock, alias);
      const listing = await resolveArtifacts(open, want, options);
      return {
        byAddress: new Map(
          listing.listed.map((item) => [
            item.path,
            {
              contentId: contentDigest(item.artifact.envelope),
              version: item.artifact.version ?? item.artifact.envelope.metadata.version,
              name: item.artifact.envelope.metadata.name,
              namespace: item.artifact.envelope.metadata.namespace,
            },
          ]),
        ),
        entries: listing.catalog.entries,
        withheld: listing.catalog.withheld ?? [],
        why: undefined,
      };
    } finally {
      await open.handle.close();
    }
  } catch (error) {
    return { byAddress: new Map(), entries: [], withheld: [], why: messageOf(error) };
  }
}

/**
 * Includes locked names the manifest does not ask for, so a withdrawal stays visible.
 * Drops pins, since asking at the pinned version would only echo it back.
 */
function asked(request: Request | undefined, lock: Lock, alias: string): [Want[], ResolveOptions] {
  if (request === undefined || request.all || request.want.length === 0) return [[], {}];
  const locked = Object.values(lock.artifacts)
    .filter((artifact) => artifact.registry === alias)
    .map((artifact) => artifact.name);
  const names = new Set([...request.want.map((item) => item.name), ...locked]);
  return [[...names].map((name) => ({ name })), {}];
}

function row(
  name: string,
  entry: LockArtifact,
  found: Head,
  pinned: string | undefined,
  targetTable: Targets,
): Checked {
  const watched = watchedFrom(entry, targetTable);
  const base = {
    name,
    registry: entry.registry,
    ...(pinned === undefined ? {} : { pinned }),
    ...(watched === undefined ? {} : { watched }),
  };
  if (found.why !== undefined) {
    return { artifact: { ...base, current: "", latest: "", moved: false, unchecked: found.why } };
  }

  const address = listedAt(entry, found.entries);
  const upstream = address === undefined ? undefined : found.byAddress.get(address);
  if (upstream === undefined && entry.origin !== undefined && entry.address === undefined) {
    return {
      artifact: {
        ...base,
        current: "",
        latest: "",
        moved: false,
        unpublished: true,
      },
    };
  }
  if (upstream === undefined) {
    const held = withheldAt(found.withheld, withheldKey(entry));
    return {
      artifact: {
        ...base,
        current: "",
        latest: "",
        moved: false,
        unchecked:
          held === undefined ? "the registry no longer publishes it" : withheldMessage(held),
      },
      withheld: held,
    };
  }

  const latest =
    upstream.version ?? (upstream.contentId === undefined ? "?" : abbreviate(upstream.contentId));
  // A row of yours whose publish the lock has not recorded yet.
  if (entry.address === undefined) {
    return {
      artifact: {
        ...base,
        current: "",
        latest,
        moved: false,
        unchecked: "it is published, but the lockfile has not recorded which version yet",
      },
    };
  }

  // An attesting source compares content, any other only its version. A latest that a
  // yank moved below what is installed is older, so it is not offered as an update.
  const moved =
    !olderThan(upstream.version, entry.version) &&
    (upstream.contentId !== undefined && entry.content !== ""
      ? upstream.contentId !== entry.content
      : upstream.version !== entry.version);

  // `current` mirrors `latest`: the version when there is one, the content digest otherwise.
  return {
    artifact: {
      ...base,
      current: entry.version ?? (entry.content === undefined ? "?" : abbreviate(entry.content)),
      latest,
      moved,
      ...(upstream.contentId === undefined && upstream.version === undefined
        ? { unchecked: "it publishes neither a content digest nor a version" }
        : {}),
    },
  };
}

function additions(
  manifest: Manifest,
  lock: Lock,
  heads: Map<string, Head>,
  yields: ReturnType<typeof yielding>,
): OutdatedArtifact[] {
  const rows: OutdatedArtifact[] = [];
  for (const [alias, found] of heads) {
    const refs = wholes(manifest, alias);
    if (refs.length === 0 || found.why !== undefined) continue;
    const locked = new Set(
      Object.values(lock.artifacts)
        .filter((entry) => entry.registry === alias)
        .map((entry) => listedAt(entry, found.entries)),
    );
    // A plugin's skills and agents install with it, so only the plugin can be new.
    const plugins = new Set(
      found.entries.filter((item) => item.kind === "plugin").map((item) => item.name),
    );
    for (const [address, upstream] of found.byAddress) {
      if (locked.has(address)) continue;
      const namespace = upstream.namespace;
      const entry = found.entries.find((item) => item.path === address);
      if (entry?.kind !== "plugin" && entry?.group !== undefined && plugins.has(entry.group)) {
        continue;
      }
      // Covered as install reads it: by a whole entry that does not leave it out.
      const covered = refs.some(
        (ref) =>
          (ref.namespace === undefined || ref.namespace === namespace) &&
          (entry === undefined || !excluded(ref, entry)),
      );
      const name = namespace === undefined ? upstream.name : `${namespace}/${upstream.name}`;
      // Update leaves it out while a folder of yours has its name.
      if (!covered || (entry !== undefined && yields(entry.kind, name))) continue;
      rows.push({
        name,
        registry: alias,
        current: "",
        latest:
          upstream.version ??
          (upstream.contentId === undefined ? "?" : abbreviate(upstream.contentId)),
        moved: true,
        added: true,
      });
    }
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

function wholes(manifest: Manifest, alias: string): Ref[] {
  return manifest.artifacts.filter((ref) => ref.registry === alias && ref.name === undefined);
}

function next(printer: Printer, moved: readonly OutdatedArtifact[], scope: Scope): void {
  const flag = scopeFlag(scope);
  // A holding pin is not actionable, and `update` never moves a watched row.
  if (moved.some((entry) => entry.pinned === undefined && entry.watched === undefined)) {
    printer.note("next", `aireg update${flag}`);
  }
  if (moved.some((entry) => entry.watched !== undefined)) {
    printer.hint(
      `Run \`aireg sync --dry-run${flag}\` to compare; a watched folder waits for \`aireg sync resolve\` before it publishes over it.`,
    );
  }
}
