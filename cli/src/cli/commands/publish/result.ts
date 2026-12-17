import type { ArtifactKind } from "#adapter/kinds.ts";
import type { ErrorCode } from "#core/errors.ts";
import type { Changes } from "#engine/publish/changes.ts";
import type { Skipped } from "#engine/publish/exports.ts";

interface PublishedArtifact {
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
  /** What this run did with it; absent under `--dry-run` and for one never sent. */
  status?: SendStatus;
  dependsOn: { to: string }[];
  /** The version the registry would serve, when its status holds it back, such as `blocked`. */
  withheld?: { version: string; status: string; reason?: string };
  /** An agent's files, when it has more than its entry. */
  files?: string[];
  filesChanged?: Changes["files"];
  dependsOnChanged?: Changes["dependsOn"];
}

/** `held`: the registry took it but does not serve it yet, such as while it awaits review. */
export type SendStatus = "published" | "unchanged" | "held" | "refused";

export interface RefusedArtifact {
  name: string;
  kind: ArtifactKind;
  registry: string;
  namespace: string;
  version: string;
  code: ErrorCode;
  message: string;
  hint?: string;
  adapter?: string;
  /** The registry's id for the failed request, for its operator to look up. */
  trace?: string;
}

export interface PublishReport {
  dryRun: boolean;
  /** `null` when each went where it came from. */
  target: { registry: string; namespace: string } | null;
  artifacts: PublishedArtifact[];
  skipped: Skipped[];
  /** What a registry refused while the rest was published; empty when nothing was. */
  refused: RefusedArtifact[];
}
