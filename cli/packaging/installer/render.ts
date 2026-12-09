import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CHECKS, DECLARED_SEPARATORS, KNOWN_AGENTS } from "#cli/prompt/caller.ts";
import { OFF_SWITCHES } from "#cli/telemetry/state.ts";
import { envName } from "#core/env.ts";
import { HOME_DIR, INSTALLER_USER_AGENT, NAME } from "#core/product.ts";
import type { ReleasePlatform } from "#core/release/platform.ts";
import type { CallerCheck } from "#core/target/contract.ts";
import { TARGETS } from "#packaging/targets.ts";
import { artifactBaseUrl, artifactsUrl, installerOrigin } from "./origin.ts";

const SH_TEMPLATE = new URL("install.sh.tmpl", import.meta.url);
const POWERSHELL_TEMPLATE = new URL("install.ps1.tmpl", import.meta.url);

const PLACEHOLDER = /\{\{([A-Za-z0-9_]+)\}\}/g;

export interface InstallerConfig {
  readonly version: string;
  /** The https release origin, such as https://aireg.sh. */
  readonly origin: string;
  readonly binaryDir: string;
}

const DIGEST_KEY = {
  "darwin-amd64": "DarwinAMD64",
  "darwin-arm64": "DarwinARM64",
  "linux-amd64": "LinuxAMD64",
  "linux-arm64": "LinuxARM64",
  "windows-amd64": "WindowsAMD64",
  "windows-arm64": "WindowsARM64",
} as const satisfies Record<ReleasePlatform, string>;

/**
 * Fails on a name with no value or a value with no name; the second catches a renamed
 * placeholder, which ships a script that can never match.
 */
export function renderTemplate(source: string, values: Readonly<Record<string, string>>): string {
  const unused = new Set(Object.keys(values));
  const rendered = source.replace(PLACEHOLDER, (_match: string, key: string): string => {
    const value = values[key];
    if (value === undefined) throw new Error(`installer template has no value for {{${key}}}`);
    unused.delete(key);
    return value;
  });
  if (unused.size > 0) {
    throw new Error(`installer template never used ${[...unused].sort().join(", ")}`);
  }
  return rendered;
}

/** Read, then checked: a missing file or a folder fails to read, and an empty file is no build. */
function digestOf(path: string): string {
  const bytes = readFileSync(path);
  if (bytes.length === 0) throw new Error(`${path} is not a built binary`);
  return createHash("sha256").update(bytes).digest("hex");
}

/** `windows` selects which platforms' digests go in. */
function installerValues(config: InstallerConfig, windows: boolean): Record<string, string> {
  const origin = installerOrigin(config.origin);
  const artifactBase = artifactBaseUrl(config.origin, config.version);
  const artifacts = artifactsUrl(config.origin);
  if (origin === undefined || artifactBase === undefined || artifacts === undefined) {
    throw new Error("installer needs an https origin with a plain path and an exact version");
  }
  const values: Record<string, string> = {
    Version: config.version,
    Origin: origin,
    ArtifactBase: artifactBase,
    Artifacts: artifacts,
    VersionEnv: envName("VERSION"),
    Name: NAME,
    HomeDir: HOME_DIR,
    HomeEnv: envName("HOME"),
  };
  for (const target of TARGETS) {
    if ((target.os === "windows") !== windows) continue;
    values[DIGEST_KEY[target.platform]] = digestOf(join(config.binaryDir, target.filename));
  }
  return values;
}

// Only these reach a script, unquoted or inside quotes.
const SAFE = {
  agent: /^[a-z0-9-]+$/,
  variable: /^[A-Z_][A-Z0-9_]*$/,
  value: /^[a-z0-9._-]+$/,
  path: /^\/[A-Za-z0-9._/-]+$/,
  separator: /^[_/@ -]$/,
};

function safe(kind: keyof typeof SAFE, value: string): string {
  if (!SAFE[kind].test(value)) throw new Error(`installer cannot carry the ${kind} ${value}`);
  return value;
}

function shellTest(check: CallerCheck): string {
  if (typeof check === "string") return `has "\${${safe("variable", check)}:-}"`;
  if ("path" in check) return `[ -e ${safe("path", check.path)} ]`;
  return `[ "$(trimmed "\${${safe("variable", check.env)}:-}")" = ${safe("value", check.equals)} ]`;
}

function powershellTest(check: CallerCheck): string {
  if (typeof check === "string") return `Test-Set '${safe("variable", check)}'`;
  if ("path" in check) return `Test-Path -LiteralPath '${safe("path", check.path)}'`;
  return `(Get-EnvValue '${safe("variable", check.env)}') -ceq '${safe("value", check.equals)}'`;
}

/** The agent checks as sh, in the order aireg tries them, so both name the same agent. */
function shellAgentValues(): Record<string, string> {
  const declared = KNOWN_AGENTS.map((id) => {
    const patterns = [`"${safe("agent", id)}"`].concat(
      DECLARED_SEPARATORS.map((separator) => `"${id}${safe("separator", separator)}"*`),
    );
    return `    ${patterns.join("|")}) echo ${id}; return ;;`;
  });
  const checks = CHECKS.map(
    ({ agent, check }) => `  if ${shellTest(check)}; then echo ${safe("agent", agent)}; return; fi`,
  );
  return {
    InstallerUserAgent: INSTALLER_USER_AGENT,
    DeclaredAgents: declared.join("\n"),
    AgentChecks: checks.join("\n"),
    TelemetryOff: OFF_SWITCHES.map((name) => shellTest(name)).join(" || "),
  };
}

/** The same checks as PowerShell. */
function powershellAgentValues(): Record<string, string> {
  const checks = CHECKS.map(
    ({ agent, check }) => `  if (${powershellTest(check)}) { return '${safe("agent", agent)}' }`,
  );
  return {
    InstallerUserAgent: INSTALLER_USER_AGENT,
    DeclaredAgents: KNOWN_AGENTS.map((id) => `'${safe("agent", id)}'`).join(", "),
    DeclaredSeparators: DECLARED_SEPARATORS.map((separator) => safe("separator", separator)).join(
      "",
    ),
    AgentChecks: checks.join("\n"),
    TelemetryOff: OFF_SWITCHES.map((name) => `(${powershellTest(name)})`).join(" -or "),
  };
}

export function renderInstaller(config: InstallerConfig): string {
  return renderTemplate(readFileSync(SH_TEMPLATE, "utf8"), {
    ...installerValues(config, false),
    ...shellAgentValues(),
  });
}

export function renderWindowsInstaller(config: InstallerConfig): string {
  return renderTemplate(readFileSync(POWERSHELL_TEMPLATE, "utf8"), {
    ...installerValues(config, true),
    ...powershellAgentValues(),
  });
}
