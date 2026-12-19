import { plural, sanitizeText } from "#adapter/text.ts";
import type { Skipped } from "#engine/publish/exports.ts";
import {
  artifactEntryKey,
  type PublishedArtifact,
  type PublishOutcome,
  type PublishProblem,
} from "./result.ts";

const MAX_CODE = 300;
const MAX_TEXT = 500;

/** Renders a publish run or dry run as GitHub-Flavored Markdown safe for pull request comments. */
export function formatPublishMarkdown(outcome: PublishOutcome): string {
  const { data, warnings, problems, since } = outcome;
  const unchangedSet = new Set(outcome.unchanged);
  const active = data.artifacts.filter((artifact) => !unchangedSet.has(keyOf(artifact)));
  const unchanged = data.artifacts.filter((artifact) => unchangedSet.has(keyOf(artifact)));

  const blocks: string[] = [data.dryRun ? "## Publish preflight" : "## Publish summary"];

  const contextLine = formatContext(data.target, data.artifacts, since);
  if (contextLine !== undefined) blocks.push(contextLine);

  blocks.push(
    formatSummary({
      dryRun: data.dryRun,
      activeCount: active.length,
      unchangedCount: unchanged.length,
      skippedCount: data.skipped.length,
      problemCount: problems.length,
    }),
  );

  if (active.length > 0) {
    blocks.push(formatTable(active, hasMultipleRegistries(active)));
  }

  if (problems.length > 0) {
    blocks.push(formatProblems(problems));
  }

  if (data.skipped.length > 0) {
    blocks.push(formatSkipped(data.skipped, data.target?.namespace));
  }

  if (warnings.length > 0) {
    blocks.push(formatWarnings(warnings));
  }

  if (unchanged.length > 0) {
    blocks.push(formatUnchanged(unchanged, hasMultipleRegistries(unchanged)));
  }

  return blocks.join("\n\n");
}

function keyOf(artifact: PublishedArtifact): string {
  return artifactEntryKey(artifact.registry, artifact.namespace, artifact.kind, artifact.name);
}

function hasMultipleRegistries(artifacts: readonly PublishedArtifact[]): boolean {
  return new Set(artifacts.map((artifact) => artifact.registry)).size > 1;
}

function formatContext(
  target: { registry: string; namespace: string } | null,
  artifacts: readonly PublishedArtifact[],
  since: string | undefined,
): string | undefined {
  const resolved = targetLabel(target, artifacts);
  if (resolved !== undefined && since !== undefined) {
    return `Target: ${markdownCode(resolved, false)} (changes since ${markdownCode(since, false)})`;
  }
  if (resolved !== undefined) return `Target: ${markdownCode(resolved, false)}`;
  if (since !== undefined) return `Changes since ${markdownCode(since, false)}`;
  return undefined;
}

function targetLabel(
  target: { registry: string; namespace: string } | null,
  artifacts: readonly PublishedArtifact[],
): string | undefined {
  if (target !== null) return `${target.registry}/${target.namespace}`;
  const registries = new Set(artifacts.map((artifact) => artifact.registry));
  if (registries.size !== 1) return undefined;
  const [registry] = registries;
  const namespaces = new Set(artifacts.map((artifact) => artifact.namespace));
  if (namespaces.size === 1) {
    const [namespace] = namespaces;
    return `${registry}/${namespace}`;
  }
  return registry;
}

interface SummaryCounts {
  dryRun: boolean;
  activeCount: number;
  unchangedCount: number;
  skippedCount: number;
  problemCount: number;
}

function formatSummary(counts: SummaryCounts): string {
  const { dryRun, activeCount, unchangedCount, skippedCount, problemCount } = counts;
  if (activeCount === 0 && problemCount === 0) {
    const notes: string[] = [];
    if (unchangedCount > 0) notes.push(`${unchangedCount} unchanged`);
    if (skippedCount > 0) notes.push(`${skippedCount} skipped`);
    return notes.length > 0
      ? `No artifacts to publish (${notes.join(", ")}).`
      : "No artifacts to publish.";
  }

  const parts: string[] = [];
  if (activeCount > 0) {
    parts.push(
      dryRun
        ? `${plural(activeCount, "artifact")} would be published`
        : `Published ${plural(activeCount, "artifact")}`,
    );
  } else {
    parts.push("No artifacts ready to publish");
  }
  if (unchangedCount > 0) parts.push(`${unchangedCount} unchanged`);
  if (skippedCount > 0) parts.push(`${skippedCount} skipped`);
  if (problemCount > 0) parts.push(plural(problemCount, "validation problem"));
  return `${parts.join(", ")}.`;
}

function formatTable(artifacts: readonly PublishedArtifact[], includeRegistry: boolean): string {
  const rows = [
    "| Artifact | Kind | Change | Version | Details |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const artifact of artifacts) {
    const address = includeRegistry
      ? `${artifact.registry}/${artifact.namespace}/${artifact.name}`
      : `${artifact.namespace}/${artifact.name}`;
    const change = changeLabel(artifact);
    const version =
      artifact.from === null
        ? markdownCode(artifact.version, true)
        : `${markdownCode(artifact.from, true)} -> ${markdownCode(artifact.version, true)}`;
    const details = formatDetails(artifact);
    rows.push(
      `| ${markdownCode(address, true)} | ${escapeMarkdownText(artifact.kind)} | ${change} | ${version} | ${details} |`,
    );
  }
  return rows.join("\n");
}

function changeLabel(artifact: PublishedArtifact): string {
  if (artifact.from === null) return "new";
  return artifact.belowLatest ? "update (below latest)" : "update";
}

function formatDetails(artifact: PublishedArtifact): string {
  const notes: string[] = [];
  const fileNote = formatFileChanges(artifact);
  if (fileNote !== undefined) notes.push(fileNote);
  const depNote = formatDependencyChanges(artifact);
  if (depNote !== undefined) notes.push(depNote);
  if (artifact.withheld !== undefined) {
    const reason =
      artifact.withheld.reason === undefined
        ? ""
        : `: ${escapeMarkdownText(artifact.withheld.reason)}`;
    notes.push(
      `previous ${escapeMarkdownText(artifact.withheld.version)} ${escapeMarkdownText(artifact.withheld.status)}${reason}`,
    );
  }
  return notes.length > 0 ? notes.join("; ") : "-";
}

function formatFileChanges(artifact: PublishedArtifact): string | undefined {
  const files = artifact.filesChanged;
  if (files === undefined) return undefined;
  const added = files.added.length;
  const changed = files.changed.length;
  const removed = files.removed.length;
  if (artifact.from === null) {
    return added > 0 ? plural(added, "file") : undefined;
  }
  const buckets: string[] = [];
  if (added > 0) buckets.push(`${added} added`);
  if (changed > 0) buckets.push(`${changed} changed`);
  if (removed > 0) buckets.push(`${removed} removed`);
  if (buckets.length === 0) return undefined;
  if (buckets.length === 1) {
    if (added > 0) return `${plural(added, "file")} added`;
    if (changed > 0) return `${plural(changed, "file")} changed`;
    return `${plural(removed, "file")} removed`;
  }
  return `files: ${buckets.join(", ")}`;
}

function formatDependencyChanges(artifact: PublishedArtifact): string | undefined {
  if (artifact.from === null) {
    return artifact.dependsOn.length > 0
      ? plural(artifact.dependsOn.length, "dependency", "dependencies")
      : undefined;
  }
  const deps = artifact.dependsOnChanged;
  if (deps === undefined) return undefined;
  const total = deps.added.length + deps.removed.length;
  if (total === 0) return undefined;
  const buckets: string[] = [];
  if (deps.added.length > 0) buckets.push(`${deps.added.length} added`);
  if (deps.removed.length > 0) buckets.push(`${deps.removed.length} removed`);
  return `dependencies: ${buckets.join(", ")}`;
}

function formatProblems(problems: readonly PublishProblem[]): string {
  const lines = ["### Validation problems", ""];
  for (const problem of problems) {
    const meta: string[] = [];
    if (problem.kind !== undefined) meta.push(escapeMarkdownText(problem.kind));
    if (problem.path !== undefined) meta.push(markdownCode(problem.path, false));
    const qualifier = meta.length > 0 ? ` (${meta.join(", ")})` : "";
    lines.push(
      `- ${markdownCode(problem.artifact, false)}${qualifier}: ${escapeMarkdownText(problem.message)}`,
    );
    if (problem.hint !== undefined) {
      lines.push(`  - Fix: ${escapeMarkdownText(problem.hint)}`);
    }
  }
  return lines.join("\n");
}

function formatSkipped(skipped: readonly Skipped[], namespace: string | undefined): string {
  const lines = ["### Skipped", ""];
  for (const item of skipped) {
    const label = namespace === undefined ? item.name : `${namespace}/${item.name}`;
    lines.push(
      `- ${markdownCode(label, false)} (${escapeMarkdownText(item.kind)}, ${markdownCode(item.path, false)}): ${escapeMarkdownText(item.reason)}`,
    );
  }
  return lines.join("\n");
}

function formatWarnings(warnings: readonly string[]): string {
  const lines = ["### Warnings", ""];
  for (const warning of warnings) {
    lines.push(`- ${escapeMarkdownText(warning)}`);
  }
  return lines.join("\n");
}

function formatUnchanged(
  artifacts: readonly PublishedArtifact[],
  includeRegistry: boolean,
): string {
  const lines = ["<details>", `<summary>Unchanged artifacts (${artifacts.length})</summary>`, ""];
  for (const artifact of artifacts) {
    const address = includeRegistry
      ? `${artifact.registry}/${artifact.namespace}/${artifact.name}`
      : `${artifact.namespace}/${artifact.name}`;
    lines.push(
      `- ${markdownCode(address, false)} (${escapeMarkdownText(artifact.kind)}, ${markdownCode(artifact.version, false)})`,
    );
  }
  lines.push("", "</details>");
  return lines.join("\n");
}

/** Strips terminal escapes, controls and bidi overrides, folds lines, and escapes Markdown/HTML. */
function escapeMarkdownText(value: string): string {
  return sanitizeText(value, MAX_TEXT)
    .replaceAll("\\", "\\\\")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("|", "\\|")
    .replaceAll("`", "\\`")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]");
}

/** Renders untrusted text as a Markdown code span without allowing HTML, table or fence breakout. */
function markdownCode(value: string, inTable: boolean): string {
  let clean = sanitizeText(value, MAX_CODE).replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  if (inTable) clean = clean.replaceAll("|", "\\|");
  const fence = "`".repeat(longestBacktickRun(clean) + 1);
  const needsPad =
    clean.startsWith("`") || clean.endsWith("`") || clean.startsWith(" ") || clean.endsWith(" ");
  return needsPad ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
}

function longestBacktickRun(text: string): number {
  let best = 0;
  let current = 0;
  for (const char of text) {
    if (char === "`") {
      current += 1;
      if (current > best) best = current;
    } else {
      current = 0;
    }
  }
  return best;
}
