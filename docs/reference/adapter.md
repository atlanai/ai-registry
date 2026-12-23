# aireg adapter

Install an adapter, or write a new one.

## Synopsis

```text
aireg adapter install <id>[@<version>] [--dry-run] [--force] [--yes]
aireg adapter list
aireg adapter remove <id> [--dry-run]
aireg adapter init <id> [--dir <folder>] [--dry-run] [--force]
```

## Description

An adapter is how aireg reads a kind of registry. Three are built in: `git` reads a registry in a git repository, `local` reads one in a folder, and `well-known` reads a site's Agent Skills index. Any other adapter is a module aireg loads from `~/.aireg/config.yml`, never from a project's manifest; a manifest names an adapter only by its id.

aireg installs adapters as signed releases that it verifies against its release server's keys. `aireg adapter init` writes a new adapter package to develop, test and contribute.

`aireg adapter` on its own runs `aireg adapter list`.

## aireg adapter install

Downloads an adapter from the release server, checks it against the release server's signing keys, and records it in `~/.aireg/config.yml`. Name a version with `@<version>`, such as `acme@1.4.0`. A running daemon restarts to load it.

After that, aireg keeps the adapter on its newest signed release: the background update check and the daemon install a newer release when the release server has one, and the daemon restarts to load it. Set `AIREG_DISABLE_UPDATE_CHECK=1` to stop this.

An adapter can name the oldest aireg it runs on, as `engines.aireg`. A command that installs or loads it on an older aireg switches to a newer aireg already installed, such as the one `aireg self update --rollback` left, or else updates aireg to its channel's newest signed release, as `aireg self update` does, and runs again. When it cannot, because it is offline, the newest release is still too old, or this aireg does not update itself, such as in CI or with `AIREG_DISABLE_UPDATE_CHECK=1`, the command fails and says which version the adapter needs. `--help` for a command the adapter adds says the same, without updating. A build run from source loads any adapter.

An adapter runs inside aireg with your access. For an adapter aireg does not trust, it asks before installing; without a terminal, pass `--yes`. A build of aireg with no release server, such as one run from source, refuses to install.

| Option | Description |
|---|---|
| `--dry-run` | Print what would be installed without installing it. |
| `--force` | Install it again even if that version is installed. |
| `-y`, `--yes` | Install an adapter aireg does not trust without asking. |

## aireg adapter list

Lists the adapters installed from the release server, with each one's version and module. Built-in adapters aren't listed; they always load. `ls` is the same command.

## aireg adapter remove

Removes an installed adapter and the versions aireg downloaded for it. `rm` is the same command. Its data folder stays. `--dry-run` prints what would be removed.

## aireg adapter init

Writes a standalone package for a new adapter, in a folder named after the id or in `--dir`:

```text
acme/
├── .gitignore               # node_modules/ and dist/
├── package.json             # depends on @atlanai/aireg as a peer, and for development
├── tsconfig.json            # compiles src/ to dist/
├── README.md                # the development loop
├── src/index.ts             # the adapter: id, kinds, dispatch, capabilities
├── src/connect.ts           # resolve and fetch, to implement
├── src/errors.ts            # failures named with the adapter's id
└── test/compliance.test.ts  # assertAdapterCompliance against the adapter
```

The package imports the adapter contract from `@atlanai/aireg`: `defineAdapter`, `assertAdapterCompliance`, `AdapterError` and the types they take. Its peer dependency is a caret range on this version of the contract, such as `^0.1`: while aireg is 0.x it accepts later patch releases of the same minor, and from 1.0 on later minor releases too.

| Option | Description |
|---|---|
| `--dir <folder>` | The folder to write the package into. |
| `--dry-run` | Print what would be written without writing it. |
| `--force` | Overwrite the folder if it exists. |

An id that is built in, `git`, `local` or `well-known`, is refused.

### Writing an adapter

- `dispatch` in `src/index.ts` names the hosts, URL schemes, sites or local paths whose addresses aireg would send to the adapter.
- `connect` in `src/connect.ts` returns a handle. `resolve` lists each artifact with the file list that describes it, and `fetch` returns one file's bytes, which must match the digest that list gives.
- An adapter that read the whole listing to its end, such as by paging to the total its server reported, returns `complete: true` from `resolve` under `all`, so aireg removes what the listing no longer holds, as [`install`](install.md) describes.
- `capabilities` turns on publishing and sign-in.

### The adapter contract

Everything `@atlanai/aireg` exports is the contract, and every export carries its documentation in its type declarations. An adapter is a `SourceAdapter`, written with `defineAdapter`:

| Member | What it is |
|---|---|
| `id`, `displayName` | The id a manifest names the adapter by, and what messages call it. |
| `protocol` | The contract version, `ADAPTER_PROTOCOL`. `defineAdapter` fills it in. |
| `artifactKinds`, `publishKinds` | The kinds it serves, and the narrower set it publishes, if any. |
| `dispatch` | The URL schemes, hosts and local paths whose addresses aireg sends to it, and `sites`: URLs of some schemes on any host but those it leaves out. A host claim wins over a site claim, which wins over a scheme claim. |
| `capabilities` | `pinsSource`, `publish`, `auth`, `messages`, `fileSpec` and `namespacePlugins`. Anything left out is off. With `namespacePlugins`, each namespace the source lists installs as one plugin in your user scope, named after it, while each artifact keeps a lockfile row of its own. |
| `configSchema` | The keys a registry's `config:` may carry for it. |
| `auth` | `login`, and optionally `address`, `refresh`, `revoke` and `oauth`. `login` returns a `Credential` and, when the registry says who signed in, an `Identity`: a `name` and an optional `account`. `oauth` returns an `OAuthClient`: the OAuth 2.0 server's `issuer`, a public `clientId` registered there for a native app, optional `scopes`, and the loopback `ports` it registered when the server pins them. Without a token, `aireg auth login` signs in there through the browser, with PKCE and a loopback redirect, and hands what it got to `login` as `oauth`. With `address`, the adapter's own address, `aireg auth login <id>` signs in there when no registry has that name: `login` gets an empty `config` and returns the `registry` it signed in to, a `SignedInRegistry` with the `name` to declare it under and the `config` that selects it. An older aireg ignores both. `revoke` runs on sign-out, and for a credential with a refresh token that a new sign-in replaces. |
| `credentialsHint`, `readOnly` | What aireg says when a person needs to set up credentials, or publishes to a registry the adapter only reads. |
| `engines` | `aireg`: the oldest aireg that can run the adapter, a plain version such as `"0.2.0"` or `">=0.2.0"`. aireg refuses an adapter with a range or a prerelease there. |
| `ready` | The prerequisites it needs on this machine, which `aireg doctor` reports, each with an optional `fix`: the command that deals with it. Give each a name of its own, such as one starting with the adapter's id: a script matches doctor's checks by name, so `daemon`, `jobs`, `logs` and doctor's other check names are taken. |
| `uninstall` | Removes what the adapter placed on this machine outside aireg's folders, such as hooks, plugin folders or rules files it owns. [`aireg self uninstall`](self.md#aireg-self-uninstall) calls it before it deletes aireg's folders, with an `UninstallContext`: `dryRun`, under which the adapter removes nothing, a cancel `signal`, and `cacheDir`, the adapter's own folder, which may not exist. It returns the absolute paths it `removed`, or would remove. A failure, or a call that doesn't finish within 30 seconds, is reported and the uninstall goes on. An older aireg doesn't call it. |
| `connect` | Opens a `SourceHandle` for one registry: `resolve`, `fetch` and `close`, and `publish`, `unpublish` and `localRoot` where it has them. |

`connect` takes a `SourceContext`: the registry's address and config, its credential, a cancel signal, request limits, a cache folder, and `userAgent`, the `User-Agent` aireg sends on its own requests, such as `aireg/0.2.0 (darwin 25.6.0; arm64) node/24.11.0`. An adapter that makes HTTP requests sends it, alone or followed by a product token of its own such as `aireg/0.2.0 (darwin 25.6.0; arm64) node/24.11.0 acme-adapter/1.4.0`, so a registry sees every client the same way. An older aireg leaves it out.

Inside a job's run, the context also carries `run`: its `trigger` (`manual`, or `schedule`, `startup` or `watch` when the daemon started it; a request that joins a run in flight keeps the run's trigger), the job's step kinds as `steps`, with composites as their leaf kinds, each once, whatever the run's mode or a step's policy, and its `traceId`, the run id's UUID as a [W3C Trace Context](https://www.w3.org/TR/trace-context/) trace id. `run` names no person or machine. Outside a job run, and on an older aireg, it is absent.

aireg sends none of it itself. An adapter that wants its registry to tell runs apart sends them on requests to its own backend: the trigger and steps as a `User-Agent` comment after its product token, such as `... acme-adapter/1.4.0 (schedule; pull+publish+prune)`, and a `traceparent` with the trace id and a new parent id per request, such as `00-<traceId>-<parent>-00`, where the parent id is 16 random lowercase hex digits, not all zeros. Step kinds come from configuration, so keep only letters, digits, `.`, `_` and `-` before putting them in a header.

Keep a shortcut meant for background work to a `trigger` of `schedule`, `startup` or `watch`; no `run`, or a trigger you do not know, is a run someone asked for.

When aireg reads a scope's registries to install, update, sync or publish, `SourceContext` also carries `targets`: the scope's targets for that run, exactly as aireg chose them from `--for`, the manifest's `targets` or the default, as current target names such as `claude-code`, with `*` expanded to every target the machine knows. Sync scans these targets' folders and those of the targets each of them reads. An entry's own targets, which `aireg add --for` records, are not in it. An adapter whose listing depends on the scope's targets reads this rather than the manifest, so it agrees with aireg about them. It is absent on older aireg, which the `userAgent` version tells apart, on the connection `aireg add` lists the registry through before it installs, on the connection a sync or publish writes through, and on commands that read no targets, such as `outdated`.

A failure is an `AdapterError` with one of six `Failure` classes, which decide whether aireg retries it and what it tells the person. `assertAdapterCompliance` checks an adapter against a registry it can read.

The package also exports what the built-in adapters use: readers and writers for a registry laid out as the [file spec](https://github.com/atlan-oss/ai-registry/blob/main/spec/file-spec.md) (`resolveFromRoot`, `openFolderRegistry`, `readIndex`, `readVersions`, `mergedIndex`, `mergedVersions`), envelope and digest helpers (`buildEnvelope`, `describeFile`, `contentDigest`, `sha256`), RFC 9457 problem helpers for an adapter that speaks HTTP (`readProblem`, `failureFromStatus`, `retryAfterMs`), SemVer ordering, and the text helpers aireg's messages are written with.

### Testing an adapter

```sh
npm install
npm test         # the compliance test, run on src/ by Node
npm run build    # compiles src/ to dist/
```

`npm test` runs `assertAdapterCompliance`, which connects to the registry the test names and checks that the adapter implements every capability it turns on, lists only the kinds it declares, and serves bytes that match each file's digest. Point the test at a registry the adapter can read, so every file is fetched and checked.

## JSON output

`list`:

```json
{"ok": true, "data": {"adapters": [{"id": "acme", "specifier": "./adapters/acme/1.4.0/adapter.mjs"}]}}
```

`install` and `remove` return `dryRun`, `action`, `id`, `specifier` and, for `install`, `version`. `init` returns `id`, `dir`, the `files` it wrote and `dryRun`.

## Exit status

- `0`: done, or already installed.
- `1`: the release server can't be reached, the adapter doesn't verify, this build has no release server, no adapter of that id is installed, or the folder for `init` already exists.
- `2`: no id was named, the id isn't valid or is built in, a version isn't exact, or an adapter aireg does not trust needs `--yes` without a terminal.

## Examples

Install an adapter:

```bash
aireg adapter install acme
```

Start a new adapter:

```bash
aireg adapter init acme
```

## See also

[`aireg registry`](registry.md), [`aireg doctor`](doctor.md), [Environment and files](environment.md), [CLI reference](index.md)
