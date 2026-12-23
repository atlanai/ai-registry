# aireg architecture

A map of the CLI's source for contributors. For what aireg does, read the [README](README.md); for what it stores on disk, [storage-spec.md](storage-spec.md).

## Layers

Each folder under `src/` imports its own files and the folders below it. Folders on one rank, `self/` and `engine/`, and `accounts/` and `adapters/`, do not import each other, except that any folder may reach a built-in adapter through its entry points. [`test/architecture.test.ts`](test/architecture.test.ts) enforces this, so a change that needs an upward import is a change to the design. A test file follows the rules of its folder and may also use the shared kit in `test/`.

Import across folders with the package's `#` names, such as `#core/errors.ts`, and with `./` inside a folder. Only `adapter/` uses `../`: it is the published contract, and `tsconfig.types.json` builds its declarations on their own, where `#` names do not resolve.

```
main.ts             parses argv and runs one command; nothing imports it
cli/                commands, prompts, rendering, the console UI, the `aireg ui` server and onboarding
daemon/             the background service: JSON-RPC server, jobs, scheduler, run history
self/  engine/      installing, updating and removing aireg itself; what the CLI and the daemon both run
accounts/ adapters/ sign-in and the registries an account reaches; the built-in adapters, git/, local/ and well-known/
core/               everything else, with no knowledge of the layers above
targets/            one typed definition per target; imports only core/target/contract.ts
adapter/            the public adapter contract; imports nothing else
```

`self/` never reaches the daemon. The update code takes the daemon restart from its caller (`RecycleDaemon` in `self/minimum-update.ts`), and `aireg self uninstall` stops the daemon in its command module. `targets/` sits below `core/`, which loads the built-in list; the contract a target is written against is the one file of `core/` it imports.

Three folders carry the word adapter. `adapter/` is the contract an adapter is written against, which the npm package exports; `adapters/` holds the adapters built into aireg; and `core/adapter/` is the host side, which finds the adapter for an address, loads it and talks to it.

The architecture test also holds every `adapters/<id>/` to the public contract and its own folder, and to the files `aireg adapter init` scaffolds: `README.md`, `index.ts` (the `defineAdapter` entry), `connect.ts`, `errors.ts` (the adapter's id and its failures) and `compliance.test.ts`, which runs `assertAdapterCompliance` against a real registry. The scaffold, a standalone package, keeps its modules under `src/` and its test under `test/`. A built-in adapter adds `api.ts`, the only module the rest of the CLI imports.

## Where things are defined once

| Concern | Module |
|---|---|
| Every name aireg leaves on disk, in the OS or in a release | `core/product.ts` |
| The `User-Agent` aireg sends, and hands adapters as `userAgent` | `core/user-agent.ts` |
| The job run a source connection serves, handed adapters as `run` | `core/run/attribution.ts` |
| Every `AIREG_*` environment setting | `core/env.ts` |
| Exit statuses, error codes and the `AiregError` base class | `core/errors.ts` |
| The message of anything thrown | `messageOf` in `adapter/errors.ts` |
| JSON-RPC error codes on the daemon socket | `daemon/rpc/codes.ts` |
| Artifact kinds | `core/kinds.ts` |
| A skill's entry file and where a plugin keeps its manifest | `adapter/kinds.ts` |
| Run states, modes and failure codes | `core/run/model.ts` |
| Job step kinds and fields | `core/config/model.ts` |
| Sync policies, dispositions and operations | `core/sync/policy.ts`, `core/sync/model.ts` |
| Readers for untrusted fields in files and RPC input | `adapter/fields.ts`, `core/fields.ts` |
| Finding, loading and calling the adapter for an address | `core/adapter/` |
| The adapters built into aireg | `adapters/index.ts` |
| What an adapter adds beside the contract: commands, actions on a kind's command, job steps and console tabs | `core/host/` |
| Reading a file spec registry from any `read(path)`, its name rules, and its folder and document names | `adapter/filespec/` |
| How a source on disk lays out what it holds, and reading one that is not a registry, such as a folder of skills | `adapter/layouts/` |
| The merges a publish writes into `versions.json` and `index.json` | `adapter/filespec/merge.ts` |
| Registry authoring: init, index, validate, kinds and offers | `core/filespec/` |
| SemVer ordering, digests, safe file reads and writes, and message text helpers | `adapter/semver.ts`, `adapter/spec/canonical.ts`, `adapter/files.ts`, `adapter/text.ts` |
| Paths, the home folder, hashing, file modes and processes | `adapter/paths.ts`, `core/fs/path.ts`, `core/fs/hash.ts`, `core/fs/mode.ts`, `core/process.ts` |
| Scaffold writes that refuse a link and never replace a file | `core/fs/fresh.ts` |
| Concurrency limits, bounded caches, and waits with a deadline | `adapter/concurrency.ts`, `adapter/lru.ts`, `core/wait.ts` |
| Front matter, read in full by the CLI, and as a YAML subset by the contract, which imports no package | `core/frontmatter.ts`, `adapter/layouts/frontmatter.ts` |
| The engine range a project or manifest needs, and refusing an older aireg | `core/engines.ts` |
| The lockfile, `.registry/manifest.lock.yml` | `core/lock.ts` |
| Running git | `adapters/git/exec.ts`, reached through `adapters/git/api.ts` |
| The scope a command installs into, how messages name it, and where it places artifacts | `core/store/paths.ts` |
| Edits to a target's own config file, such as registering a plugin | `core/target/register/` |
| A command's name, options, help and docs link | `cli/commands/<command>/spec.ts` |
| A command's `--json` data, as types, and as the published schema checked against them | `cli/commands/<command>/result.ts`, `scripts/schema/output/<command>.ts` |
| Usage errors for a missing or stray argument | `needsInput` and `noArguments` in `cli/options/parse.ts` |
| Status marks and the closing line of a dry run | `GLYPH` in `core/term/theme.ts`, `Printer.dryRun` |
| The command types; the built-in specs in help order and the names they reserve; each built-in's lazy module | `cli/commands/command.ts`, `cli/commands/builtins.ts`, `cli/commands/index.ts` |
| The values a release build stamps in, for tsup and `bun build --compile` | `packaging/defines.ts` |

## How a command runs

1. `main.ts` finds the command in `cli/commands/index.ts` and loads its module.
2. The command's module is a `defineCommand` (`cli/commands/define.ts`). Its `parse` turns argv into typed options with `cli/options/parse.ts`, refusing a bad command line before anything is read; its `run` returns the result as data, and `defineCommand` prints it once: the `--json` envelope, or the command's `text`. When the text needs facts the published data leaves out, `run` returns them too and `data` picks what `--json` prints; a check that found problems says so with `ok`. A command that prints as it goes, such as `logs --follow`, returns `STREAMED`. Commands that touch a scope read it once: the project's or your user scope's `.registry/manifest.yml` and `manifest.lock.yml`.
3. Installing commands call `engine/install/pipeline.ts`, which acquires each registry through its adapter (`core/adapter/`), builds a plan (`core/plan/build/build.ts`) and, through one guarded commit, applies it (`core/plan/apply/apply.ts`) under the scope's lease (`core/lease/lease.ts`). How the run is shown is the command's, through `cli/render/plan.ts`.
4. Placement in each target folder follows the target's definition (`src/targets/`, applied by `core/target/`), including any config file the target needs edited, such as Codex's `config.toml`.
5. A failure is an `AiregError`; `cli/render/error.ts` prints it, or its `--json` form, and returns its exit status.

Background jobs run the same engine from the daemon (`daemon/runs/runner.ts`), so a sync started by hand and one started by the scheduler behave the same: both write through the pipeline's `commit`, after the same recovery, refusals and hooks. A job whose adapter step names folders in its `watch` also falls due a few seconds after they change (`daemon/runs/watcher.ts`), admitted by the scheduler like a scheduled run; a change that lands mid-run queues one more.

## Extending aireg

- **A target:** copy the closest module in `src/targets/` to `<id>.ts` and edit it with `defineTarget`, typed by `core/target/contract.ts`: its `roots`, the `detect` signals that it is installed, and under `kinds` where each kind goes. Use `reads` when it already loads another target's folder, and `register` and `manifest` entries only when it needs a config edit to load a plugin. Its `id` is the name the tool goes by in the industry, such as `claude-code`; `aliases` keeps an earlier id working, and `canonicalId` in `core/target/ids.ts` is where every id read from a flag or a file is resolved. List it in `src/targets/index.ts`; a test checks every target's ids, templates and paths. No code branches on a target's name: extend the contract instead. Record what each mapping rests on in `test/conformance/<id>/EVIDENCE.md` and prove it with a conformance test. A person can also define one as a JSON file, which `core/target/load.ts` reads and checks.
- **A codec:** a pure function in `core/target/codecs/`, listed in the `Codec` type, `applyCodec` and `scripts/schema/target.ts`. A definition only names a codec, so a target file never carries code.
- **An adapter:** implement the contract in `src/adapter/` with `defineAdapter`, and check it with `assertAdapterCompliance`. `aireg adapter init <id>` scaffolds one as a standalone package that imports the contract from `@atlanai/aireg`. Any other adapter installs from the release server with `aireg adapter install`. A store laid out as the file spec reads through `resolveFromRoot` and, on disk, `openFolderRegistry`; a built-in adapter whose source is a folder reads it through `openLayoutRoot` in `adapter/layouts/`, which tells a registry from a folder of skills and reads either. Built-in adapters live in `src/adapters/<id>/` with the same layout, and say through the contract what the CLI needs, such as `credentialsHint`, `readOnly` and the `fileSpec` capability, so no command branches on an adapter's id.
- **A command:** write its spec, with its options, examples and docs page, in `cli/commands/<command>/spec.ts`, its module at `cli/commands/<command>.ts`, then list the spec in `cli/commands/builtins.ts` and the module in `cli/commands/index.ts`. A command with actions keeps each action's module beside the spec, in `cli/commands/<command>/<action>.ts`, such as `cli/commands/self/update.ts`. A command module imports its own spec and `command.ts`, never `index.ts`, so loading the table never loads a command. Help and the command map (`aireg --map`) read the table.
- **An environment setting:** add it to `SETTINGS` in `core/env.ts`. A test fails until `docs/reference/environment.md` documents it.
- **An error:** throw `AiregError` with an `ErrorCode`, or extend it for a domain error. A new code needs an exit status in `core/errors.ts` and a row in `docs/reference/output.md`.

## Tests

Vitest runs five projects. `pnpm test` runs them all, and `pnpm run test:unit`, `test:integration`, `test:e2e`, `test:contract` and `test:conformance` run one each.

| Project | Where | What |
|---|---|---|
| unit | `src/**/*.test.ts` beside the code, the tests in `scripts/` and `packaging/`, and `test/architecture.test.ts` | Logic that is hard to reach through the CLI and costly to get wrong, and the import directions between layers. |
| integration | `test/integration/` | Several modules together, in process, such as a client driving the daemon. |
| e2e | `test/e2e/`, `test/scenarios/` | The built CLI in an isolated home, as a person uses it. Most tests belong here. |
| contract | `test/contract/` | The JSON Schemas against the spec, the generated schemas against their definitions, and, in `test/contract/output/<command>.test.ts`, each command's real `--json` data against its published schema. |
| conformance | `test/conformance/` | Each target against its evidence: what aireg places, and, with `AIREG_CONFORMANCE=1` and the target installed, what the target itself loads. |

A test that starts a daemon runtime, opens a socket or drives a client against a server is an integration test even when it covers one module, under `test/integration/<area>/`; the module's own test file keeps its in-process tests.

`test/kit/` holds what tests share: fixtures that give each test its own home, project, daemon and git identity and clean them up, builders for registries, manifests, locks and plans, and one redaction for paths, digests, times and versions. `test/fixtures/` holds static files only.

A scenario in `test/scenarios/*.md` is a CLI session: `$ aireg ...` lines with the output expected, `? <code>` for an exit status, and `file` blocks for what should be on disk. `UPDATE_SCENARIOS=1` rewrites the expected output after a deliberate change.

`pnpm run verify` runs the typecheck, lint, dead-code check, third-party notices check, build, package check and tests.

### What to test

Test what a person using aireg, writing a registry or writing an adapter would notice, at the level where they would notice it.

- A bug fix comes with a regression test that fails without the fix. Add it to the existing file for that area.
- New or changed user-visible behavior comes with one test where a user sees it: an e2e test through the built CLI, the `--json` contract for output shape, or a conformance test for where a target's files land.
- Write a unit test only for logic that is hard to reach through the CLI and costly to get wrong: path containment and link guards, secret handling, signature and digest checks, sync conflict decisions, lockfile and manifest parsing, and concurrency.
- A refactor, a rename, a docs change or internal plumbing needs no new test. The tests that already pass are the proof.
- Some tests keep a generated file or a doc in step with the code, such as the schemas, the environment and error-code tables, and the target definitions. Keep these.

Before adding a test, check that no existing test covers the behavior. Leave out:

- tests of a private helper, a constant, a type or an internal data shape
- variants across flag aliases, output formats or near-identical fixtures, unless the variant behaves differently
- snapshots of wording or formatting, beyond the root `--help` page and the scenarios
- the same assertion at a second layer
- mocks of the module's own collaborators where a temporary home, project or registry would do

Lint fails on a function whose cognitive complexity is over 25, a function with more than six parameters, an import cycle, a barrel or `export *` module, an import below other code, a nested ternary, a switch over a union that misses a case, a file name that is not kebab-case, and a test that asserts nothing, asserts conditionally or is named `it`. `biome.json` lists no exceptions per file: fix the code instead.

Lint also warns about a function over 100 lines or a file over 1000, blank lines aside and outside tests, and a reassigned parameter. These prompt a look, not a split: split a file when it holds more than one concern. Existing code may carry these warnings, but a pull request must leave every file it adds or edits free of them: CI runs `pnpm run lint:changed --since=<base>`, which fails on any warning in those files. Run it before you push, with `--since=origin/main`.

## Code layout

- **File names** are kebab-case and name one concern; the folder gives the context, so `manifest/parse.ts`, not `manifest-parser.ts`. There is no `utils.ts`: a helper one folder uses stays in that folder, one a command group shares goes in `commands/<command>/shared.ts`, and one several layers share is a named module in `core/` or `adapter/`.
- **`model.ts`** holds a feature's types, constants and small type guards; **`errors.ts`** holds its error classes and the functions that build them; **`index.ts`** is only an entry point, such as `adapter/index.ts`, never an implementation.
- **Import a name from the module that defines it.** Nothing in `src/` re-exports another module except the published entry `adapter/index.ts` and each built-in adapter's `api.ts`.
- **A large module splits by concern, not by length.** Split when its parts change for different reasons, its importers use separate groups of its exports, or it cannot be named without "and". A long module that is one concern, such as a target definition or the adapter contract, stays whole.
- **Inside a file**, imports come first, then types and constants, then the exported entry points, each followed by the private helpers it calls in the order it calls them. A constant one function uses sits directly above it.

## Comments

A comment says why: a constraint, an invariant, an ordering, a platform quirk, a compatibility reason or a link. What the code does, the name and the type already say; when they do not, rename. JSDoc is for the published contract in `adapter/`, `core/target/contract.ts`, `core/product.ts`, the settings in `core/env.ts` and the command specs, one line where it fits. Elsewhere a doc comment on a declaration or field is at most two lines, and only for what its name and type cannot say, such as what an absent value means. A `//` above a statement is at most two lines.


## Messages

Everything aireg prints is read by a person first: say what happened, then what to do.

- **Errors** are one sentence about what is wrong: `No registry named "acme".`
- **Hints** say what to do next, with any command in backticks: ``Run `aireg registry list` to see the registries this project declares.``
- **Warnings** say what happened and what it means: `Skipped pr-review, which was edited after it was installed.`
- **Results** start with the outcome in the past tense, `Installed 3 artifacts.`, or with "Would" on a dry run.
- **Notes** under a result have a lowercase label of at most five characters; a `next` note is the bare command.
- **Help** summaries and option descriptions are fragments with no period.

Sentences use sentence case and American spelling, with no contractions or em dashes. Count, list and quote with `plural`, `list` and `quoted` from `adapter/text.ts`. Scripts branch on the `--json` error code and the exit status, so the code stays stable while the words improve.

Use the same word for the same thing:

| Say | Not |
|---|---|
| registry | source, alias, origin, marketplace |
| artifact, or skill or agent when the kind is known | item, package, entry |
| this project, your user scope | a bare "scope" |
| lockfile | lock |
| sync | reconcile |
| edited, missing, out of date, changed | drift |
| release server | origin |

## Release builds

A release build stamps four settings into the binary, which never reads them at run time: `AIREG_RELEASE_VERSION` (the version it reports, by default `package.json`'s), `AIREG_RELEASE_ORIGIN` (the release server it updates from; without one it does not update itself), `AIREG_RELEASE_KEYRING` (the keys it trusts to sign releases, base64) and `AIREG_RELEASE_COMMIT`.
