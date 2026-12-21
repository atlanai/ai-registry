/**
 * Every name aireg leaves on disk, in the OS or in a release. Messages write
 * "aireg" as text; only a name the system or a file holds is built from NAME.
 */
export const NAME = "aireg";

/** The tool's home under `$HOME`. */
export const HOME_DIR = `.${NAME}`;

/** The background service's name per service manager; launchd wants a reverse-DNS label. */
export const SERVICE = {
  launchd: `sh.${NAME}.daemon`,
  systemd: `${NAME}-daemon`,
  runKey: `${NAME[0]?.toUpperCase()}${NAME.slice(1)}Daemon`,
} as const;

/** Where your own target definitions sit under the home. */
export const TARGETS_DIR = "targets";

/** Where aireg 0.1 kept them. */
export const LEGACY_TARGETS_DIR = "harnesses";

/** Files under the home whose names carry the tool's. */
export const DATABASE_FILE = `${NAME}.db`;

export const LOG_FILE = `${NAME}.log`;

/** A fetch in progress beside the digest folders under `cache/.staging/sha256/`. */
export const STAGING_PREFIX = ".staging-";

/** In the daemon's state folder; its mtime is when the cache was last swept. */
export const CACHE_SWEPT_FILE = "cache-swept";

/** In the daemon's state folder: when the cache sweep's clock started, so nothing older is judged. */
export const CACHE_CLOCK_FILE = "cache-clock";

/** Usage events: the install ID and the notice shown, in the home, and the path on the release server. */
export const TELEMETRY_ID_FILE = "telemetry-id";
export const TELEMETRY_NOTICE_FILE = "telemetry-notice";
export const TELEMETRY_PATH = "/t";

/** The CLI's executable on disk; Windows finds a program by its extension. */
export function executableFile(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `${NAME}.exe` : NAME;
}

export function releaseBinary(platform: string): string {
  return `${NAME}-${platform}${platform.startsWith("windows-") ? ".exe" : ""}`;
}

/** A user variable set and cleared again, so Windows tells running programs that PATH changed. */
export const PATH_REFRESH_VARIABLE = `${NAME.toUpperCase()}_PATH_REFRESH`;

/** An adapter's file on the release server; the path already says it is aireg's, so no prefix. */
export const RELEASE_ADAPTER_FILE = "adapter.mjs";

/** What an installed adapter is saved as, under `adapters/<id>/<version>/`. */
export const ADAPTER_MODULE_FILE = "adapter.mjs";

/** The User-Agent product an install script downloads a release as, which the release server counts installs by. */
export const INSTALLER_USER_AGENT = `${NAME}-install`;

/** The git tag a release is made under, as the release workflow writes it. */
export function releaseTag(version: string): string {
  return `${NAME}-v${version}`;
}

/** Who publishes aireg, as NOTICE says and a Windows binary's properties show. */
export const PUBLISHER = "Atlan Pte. Ltd.";

/** The npm package that publishes the adapter contract an adapter builds on. */
export const PACKAGE = `@atlanai/${NAME}`;

const OWNER = "atlan-oss";

export const REPOSITORY_NAME = "ai-registry";

/** The project's repository, as a git registry address; it also holds the `/aireg` skills. */
export const REPOSITORY = `github.com/${OWNER}/${REPOSITORY_NAME}`;

/** The documentation site, served at the repository's GitHub Pages custom domain, as `site_url` in mkdocs.yml publishes it. */
export const DOCS_URL = "https://docs.getairegistry.com/";

/** The native entry file for an A2A agent in a registry. */
export const AGENT_CARD_ENTRY = "agent-card.json";

/** Hidden flags aireg launches itself with. */
export const DAEMON_FLAG = "--internal-daemon";
export const UPDATE_CHECK_FLAG = "--internal-update-check";
export const REMOVE_AFTER_FLAG = "--internal-remove-after";
export const TELEMETRY_FLAG = "--internal-telemetry";

export const UI_DEFAULT_PORT = 3456;
/** Under aireg's home: one private file per running `aireg ui`, keyed by the folder it serves. */
export const UI_RUNTIME_DIR = "ui";
