# aireg publish

Publish artifacts to a registry, as new versions.

## Synopsis

```text
aireg publish [<path> | <glob> | <name>]... [--to <registry>/<namespace>[/<name>[@<version>]]]
              [--to <folder>/<namespace>]
              [--bump patch | minor | major] [-m <message>] [--changed-since <commit>]
              [--format text | markdown]
              [-g] [-y] [--dry-run] [--force]
```

## Description

`aireg publish` sends skills and agents to a registry as new versions. Each argument can be:

- a path to a skill folder (a folder holding `SKILL.md`) or to an agent's `.md` file
- a glob over paths, such as `'.claude/skills/*'`
- the name of an installed artifact, to publish the edits you made to it

With no arguments, `publish` takes the work edited in this scope: installed artifacts you changed, and skills and agents in your target folders that no registry has yet. On a terminal it asks which to publish. Without a terminal, pass `--yes` to publish all of them. Two skills of one name whose files differ are left out with a warning: publish the one you mean by its path.

### Where it goes

For each artifact, `publish` uses the first of these that applies:

1. `--to`
2. The registry and namespace an installed artifact came from
3. The default set with `aireg config set defaults.namespace <registry>/<namespace>`, if this scope declares that registry
4. On a terminal, it asks, offering only the registries that accept a publish

The registry must be declared in the project or your user scope. See [`aireg registry add`](registry.md#aireg-registry-add). A path names a registry folder instead, such as `--to ../acme-registry/engineering`, and needs no declaration.

### Versions

A first publish is version `0.1.0`. After that, `publish` takes the next patch version, or the version `--bump` names. To publish an exact version, add it to `--to`, such as `--to acme/engineering/pr-review@2.0.0`. A published version is never rewritten. After a version that isn't SemVer, such as `1`, there is no next version to work out, so `publish` asks you to name one.

An artifact whose files match the newest published version is listed as `same` and not sent. On a terminal, when an artifact changed and you didn't pass `--bump`, `publish` asks how big a change it is.

Before sending, `publish` lists each artifact as `add`, `update` with its old and new version, or `same`, and asks to confirm. It refuses a skill that [`aireg registry validate`](registry.md#aireg-registry-validate) would reject. It also refuses two paths in one call whose artifacts share a kind and name, since both would be written as one version; the same folder named twice is published once.

### What it sends

Everything in the artifact's folder is published, except version-control folders, OS files such as `.DS_Store`, and `node_modules/`. A file that may hold credentials is refused, with its path, rather than published: `.env` and `.env.*` (but not `.env.example`, `.env.sample` or `.env.template`), `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, `credentials.json`, SSH private keys such as `id_rsa`, and `*.pem`, `*.key`, `*.p12` and `*.pfx` files. Move such a file out of the folder before publishing. A [watch job](job.md) applies the same rules, and never offers an artifact a registry installed, linked or copied, as your own work.

### Git registries

aireg doesn't publish to a registry in a git repository. Without `--to`, when every declared registry is a git one, `publish` says so before asking anything. Publish into your clone of it, then commit and push with git:

```bash
aireg publish .claude/skills/triage --to ../acme-registry/engineering
```

```text
../acme-registry  /home/me/acme-registry
  add     engineering/skill/triage  0.1.0
✓ Published triage to ../acme-registry.
  next   cd ../acme-registry && git add . && git commit -m "add triage 0.1.0" && git push
```

The `next` line is the git command that commits the new version in the registry's clone and pushes it. Once the change merges, machines that sync with the registry take the new version within 15 minutes, and projects take it with [`aireg update`](update.md).

When your clone is behind, a teammate may already have pushed the version you published. If the registry your project installs from already serves that version with other files, `publish` keeps your copy, which still reads as edited, and warns you. Your push is then rejected. Reset your clone to the registry's branch and publish again. Since a newer version now exists, `publish` asks you to redo your edit on it or pass `--force`, as for exit status `3`.

Into a registry folder, an agent goes in as `AGENT.md`. A coding agent's own file, such as `.claude/agents/reviewer.md`, goes in as it is, named after the file when its front matter has no `name`, and aireg checks it as `aireg registry validate` would.

## Options

| Option | Description |
|---|---|
| `--to <registry>/<namespace>` | Where to publish. Add `/<name>` to publish one artifact under that name, and `/<name>@<version>` to publish it at an exact version. A path, such as `../acme-registry/engineering`, publishes into that registry folder. |
| `--bump patch | minor | major` | How far to move the version. Defaults to `patch`. |
| `-m`, `--message <message>` | The change message, for a registry that records one. Defaults to a message naming each artifact and its version. A registry folder records none, so put it in your git commit instead. |
| `--changed-since <commit>` | Publish only the artifacts whose files changed since this git commit. The commit must be in the repository's history. |
| `--format text \| markdown` | Output format for the report. Defaults to `text`. Use `markdown` for a pull request summary; cannot be combined with `--json`. |
| `--force` | Publish an edit made on an older version over a newer one published since. |
| `-y`, `--yes` | Publish without asking. With no arguments, publish everything edited here. |
| `--dry-run` | Print what would be published, and send nothing. |

`publish` also takes `-g`. Outside a project it uses your user scope and says so. See [Command options](options.md#command-options).

## Markdown output

With `--format markdown`, `publish` writes a GitHub-Flavored Markdown report to stdout instead of interactive text output.
Combine it with `--dry-run` and `--changed-since` to preview in a pull request what a merge will publish, including new versions, unchanged artifacts, skipped exports, warnings, and validation problems:

```bash
aireg publish '.claude/skills/*' --to ./registry/engineering \
  --dry-run --changed-since origin/main --format markdown
```

```markdown
## Publish preflight

Target: `./registry/engineering` (changes since `origin/main`)

2 artifacts would be published.

| Artifact | Kind | Change | Version | Details |
| --- | --- | --- | --- | --- |
| `engineering/deploy` | skill | new | `0.1.0` | 1 file |
| `engineering/lint` | skill | update | `0.1.0` -> `0.1.1` | 1 file changed |
```

Under `--dry-run --format markdown`, validation problems across all selected artifacts are collected and listed under a `Validation problems` section alongside any valid artifacts, and `publish` still exits with a non-zero status (`1`, or `3` when an edited copy is behind the latest published version) so CI checks fail until the problems are fixed.
Passing an unknown `--format` value or combining `--format` with `--json` exits with status `2`.
Untrusted artifact names, paths, messages, and reasons are sanitized and escaped so they cannot break the Markdown table or inject raw HTML into pull request comments.

## JSON output

With `--json`, `publish` asks no questions and prints each artifact with its old and new version, and where it went:

```json
{"ok": true, "data": {"dryRun": false, "artifacts": [{"name": "triage", "kind": "skill", "registry": "acme", "namespace": "engineering", "from": "1.2.0", "version": "1.2.1", "digest": "sha256:9f2c...", "published": true}]}}
```

`registry` is the registry's name, or for `--to <folder>`, the registry folder as `--to` gave it. `from` is `null` for a new artifact, and `published` is `false` for one already published or under `--dry-run`. `digest` is the artifact's content identity: its files and dependencies, but not its version. Two runs give the same digest exactly when they would publish the same content.

When the registry holds the version it would serve back by its status, such as `blocked` or `pending_review`, the artifact also carries `withheld`: that version, its `status`, and the `reason` when the registry gives one. `from` is then that version, so a held-back artifact does not read as new.

## Exit status

- `0`: published, nothing new to publish, a dry run, or canceled at a question.
- `1`: the registry isn't declared, a path isn't a skill or an agent or holds a symlink, nothing matches an argument, a skill would fail `aireg registry validate`, or the version is already published.
- `2`: the registry doesn't accept published work, as a git registry doesn't, `--to` names no namespace or an invalid name, an artifact has nowhere to go, nothing was named without `--yes` and aireg can't ask, `--changed-since` names a commit that isn't in the repository, `--format` has an unknown value or is combined with `--json`, or a `--to` path isn't inside a registry folder.
- `3`: the artifact was edited from an older version than the one published since. Install the newer version and redo the edit, or pass `--force`.

## Repository exports

Declare what this repository publishes in `.registry/manifest.yml`, then run `aireg publish` (or `aireg publish --dry-run --json` to preview):

```yaml
registries:
  acme: https://registry.example.com
artifacts:
  - acme/platform/skill/sql-style@0.1.2
exports:
  - path: skills/review
  - path: agents/reviewer
    depends_on:
      - ./skills/review
      - acme/platform/skill/sql-style
publish:
  to: acme/engineering
```

`depends_on` names an artifact in the project, as `./<path>`, or a declared installed artifact. A path no entry reaches is exported with it, at its next version; one an entry keeps with `publish: false` or leaves out with `exclude` is refused. Remote pins belong in `artifacts:`; publish records the exact installed release label and refuses a stale pin until `aireg install` updates it. Dependencies must belong to the publishing registry. An unpinned parent gets a new version when its exact dependency changes; bump a fixed parent version explicitly.

An agent folder contains `AGENT.md` and its companion files. Exports may set `version`, `include` (with optional `as`), and `publish: false`. `include` lists the only files an artifact publishes besides its `AGENT.md` or `SKILL.md`, so a folder agent with `include` leaves out every companion file it doesn't list. The preview shows added, modified and removed files; publishing looks up each exported artifact by name instead of resolving the entire registry.

## Examples

Publish a skill to a team registry:

```bash
aireg publish .claude/skills/triage --to acme/engineering
```

Publish a new minor version of an installed skill you edited:

```bash
aireg publish pr-review --bump minor
```

Publish every skill in a repository, without asking:

```bash
aireg publish '.claude/skills/*' --to acme/engineering --yes
```

Publish only what changed in the last commit:

```bash
aireg publish '.claude/skills/*' --to acme/engineering --changed-since HEAD~1 --yes
```

## See also

[`aireg sync`](sync.md), [`aireg skill`](kinds.md), [`aireg registry`](registry.md), [`aireg status`](status.md), [CLI reference](index.md)
