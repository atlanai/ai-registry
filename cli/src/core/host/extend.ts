import type { SourceAdapter, SourceContext } from "#adapter/index.ts";
import type { Account, Step } from "#core/config/model.ts";
import type { ItemSettled, RunCounts, TerminalRunState } from "#core/run/model.ts";
import type { RunStore } from "#core/run/store.ts";
import type { Printer } from "#core/term/printer.ts";
import type { PanelContribution, UpstreamContribution } from "./panel.ts";

export interface ExtensionHost {
  version: string;
  connectAccount(
    account: Account,
    alias: string,
    signal: AbortSignal,
  ): Promise<{ adapter: SourceAdapter; context: SourceContext }>;
  openRunStore(): Promise<RunStore>;
}

export interface HostCommandContext {
  argv: string[];
  cwd: string;
  printer: Printer;
  host: ExtensionHost;
  exit?: number;
}

/** An action of an adapter's command; a bare name is one with no summary. */
export interface ActionContribution {
  name: string;
  /** One line, shown beside it in `aireg <command> --help`. */
  summary?: string;
  /** Still runs, but help and `--map` leave it out. */
  hidden?: boolean;
}

export interface CommandContribution {
  name: string;
  aliases?: readonly string[];
  /** Names it still answers to that help and `--map` never list. */
  hiddenAliases?: readonly string[];
  summary: string;
  group: string;
  actions?: readonly (string | ActionContribution)[];
  usage?: readonly string[];
  /** For help and `--map` only; the command still parses its own argv. */
  options?: readonly OptionSpec[];
  examples?: readonly Example[];
  docs?: string;
  load: () => Promise<{ run: (context: HostCommandContext) => Promise<void> }>;
}

/** The adapter parses its own argv, but `options` must be whole: they tell an action from a value. */
interface KindActionContribution extends ActionContribution {
  usage?: readonly string[];
  options?: readonly OptionSpec[];
  examples?: readonly Example[];
}

/** Actions on the command of a kind, such as `aireg mcp`, whose name an adapter cannot take. */
export interface KindActionsContribution {
  kind: string;
  /** Said in place of the command's own summary. */
  summary?: string;
  /** Beside `new` and `bump`, which stay aireg's. The first also runs when none is typed. */
  actions: readonly KindActionContribution[];
  load: CommandContribution["load"];
}

interface JobHooks {
  event(type: string, step: string, artifact?: string, data?: unknown): void;
  item(artifact: string, step: string, settled: ItemSettled, data?: unknown): void;
}

interface StepRunInput {
  step: Step;
  account: Account;
  store: RunStore;
  runId: string;
  version: string;
  signal: AbortSignal;
  hooks: JobHooks;
  host: ExtensionHost;
}

export interface StepRunResult {
  state: TerminalRunState;
  counts: RunCounts;
  errorCode?: string;
  retryable?: boolean;
}

export interface FlagSpec {
  type: "string" | "boolean";
  multiple?: boolean;
}

export interface OptionSpec {
  readonly flag: `--${string}`;
  readonly short?: `-${string}`;
  /** Set only on an option that takes a value; help prints it after the flag. */
  readonly value?: string;
  readonly multiple?: true;
  readonly choices?: readonly string[];
  /** The parser hands the value over as a number. */
  readonly integer?: { readonly min?: number; readonly max?: number };
  readonly describe: string;
}

export interface Example {
  readonly command: string;
  readonly what: string;
}

/** Kinds rather than job types: an adapter's step sits beside aireg's own in one graph. */
export interface StepContribution {
  kind: string;
  /** Without dashes: `probe` for `--probe`. */
  flag?: string;
  /** Extra `job add` options, which aireg never names. */
  options?: Readonly<Record<string, FlagSpec>>;
  /** Maps those options onto the fields a step of this kind carries. */
  params?(flags: Readonly<Record<string, unknown>>): Record<string, unknown>;
  run(input: StepRunInput): Promise<StepRunResult>;
  describe?(step: Step, registry: string): string;
  /** Keep the job on its interval when nothing changes, instead of backing off. */
  steady?: boolean;
  /**
   * Absolute folders whose changes also start the job, under the same cap, pause and backoff.
   * Called on every config change, so keep it cheap; `run` must write nothing when nothing changed.
   */
  watch?(step: Step, account: Account): readonly string[];
}

/**
 * Merged by the host at load so a new command is never a branch in the client.
 * Kept out of the published types.
 */
export interface AdapterExtension {
  commands?: readonly CommandContribution[];
  kindActions?: readonly KindActionsContribution[];
  steps?: readonly StepContribution[];
  // biome-ignore lint/suspicious/noExplicitAny: each panel names its own state.
  panels?: readonly PanelContribution<any>[];
  upstream?: UpstreamContribution;
}

export function extensionOf(adapter: SourceAdapter): AdapterExtension | undefined {
  const extend: unknown = (adapter as { extend?: unknown }).extend;
  return typeof extend === "object" && extend !== null ? (extend as AdapterExtension) : undefined;
}
