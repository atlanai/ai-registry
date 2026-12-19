import type { ArtifactKind } from "#adapter/kinds.ts";
import type { ExitCode } from "#core/errors.ts";
import type { Changes } from "#engine/publish/changes.ts";
import type { Skipped } from "#engine/publish/exports.ts";

export interface PublishedArtifact {
  name: string;
  kind: ArtifactKind;
  /** The registry's name, or for `--to <folder>`, the folder as `--to` gave it. */
  registry: string;
  namespace: string;
  /** `null` when the registry does not hold it yet. */
  from: string | null;
  version: string;
  /** Leaves out the version. */
  digest: string;
  belowLatest: boolean;
  published: boolean;
  dependsOn: { to: string }[];
  /** The version the registry would serve, when its status holds it back, such as `blocked`. */
  withheld?: { version: string; status: string; reason?: string };
  /** An agent's files, when it has more than its entry. */
  files?: string[];
  filesChanged?: Changes["files"];
  dependsOnChanged?: Changes["dependsOn"];
}

export interface PublishReport {
  dryRun: boolean;
  /** `null` when each went where it came from. */
  target: { registry: string; namespace: string } | null;
  artifacts: PublishedArtifact[];
  skipped: Skipped[];
}

export interface PublishProblem {
  artifact: string;
  kind?: ArtifactKind | undefined;
  path?: string | undefined;
  message: string;
  hint?: string | undefined;
  exitCode: ExitCode;
}

export interface PublishOutcome {
  data: PublishReport;
  /** Keys (`registry/namespace/kind/name`) for artifacts whose content already matches the registry. */
  unchanged: string[];
  warnings: string[];
  problems: PublishProblem[];
  since?: string | undefined;
}

export function artifactEntryKey(
  registry: string,
  namespace: string,
  kind: ArtifactKind,
  name: string,
): string {
  return `${registry}/${namespace}/${kind}/${name}`;
}
