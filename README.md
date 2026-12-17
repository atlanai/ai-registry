<p align="center">
  <img src="docs/assets/readme-header.png" alt="ai-registry: every team publishes its skills and agents to one governed registry, and every agent syncs from it" width="100%">
</p>

<p align="center">
  <a href="https://github.com/atlanai/ai-registry/actions/workflows/ci.yml"><img src="https://github.com/atlanai/ai-registry/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://atlanai.github.io/ai-registry/"><img src="https://github.com/atlanai/ai-registry/actions/workflows/docs.yml/badge.svg" alt="Docs"></a>
  <a href="https://github.com/atlanai/ai-registry/releases"><img src="https://img.shields.io/github/v/release/atlanai/ai-registry?display_name=release&label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue" alt="License: Apache 2.0"></a>
</p>

<p align="center"><strong>An open specification to build agent registries.</strong></p>

## What is ai-registry?

An agent registry stores your organization's AI artifacts and manages their lifecycle. It's the source of truth for the skills and agents your teams share, so everyone works from the same verified version of each skill and agent, no matter what team they're on or coding agent they use. However, registries today are often tied to one ecosystem or one vendor's storage, so only that vendor's tools can read your artifacts, and moving them means a migration.

**ai-registry is an open standard that enables anyone to build an open, interoperable agent registry.**

- **Open format:** Today each registry, and each coding agent's own store, has its own format for versions, ownership and approvals, so every client needs a connector per registry. With an open specification, a client integrates once, reads any registry that implements it, and installs into any agent.
- **Open storage:** Today a registry is tied to its own storage, so its records can only be read through that registry's software. With an open specification, a registry is just a set of files in a defined layout, so you can build one on infrastructure you already have, such as a git repository or an object storage bucket. The aireg CLI reads registries in folders and git repositories today.

### Why not just a git repository of skills, or a plugin marketplace?

In a plain repository of skills or a marketplace, everyone gets whatever copy is there when they install, so teammates end up running different copies, and nobody can tell which. A registry can live in a git repository too, but it pins and verifies every version, gives every machine identical bytes, rolls back or yanks a version for everyone, and keeps all your coding agents in sync from one record.

## See it work

**1. Ensure skills are consistent across harnesses.** Alice asks Claude Code to put her pr-review skill in a team registry. Her agent creates the registry, releases pr-review as 0.1.0, and installs that version for both Claude Code and Codex.

![Alice asks Claude Code to put pr-review in a team registry; the agent releases it as 0.1.0 and installs it for Claude Code and Codex](docs/assets/demo/1-sync-harnesses.gif)

**2. Easily share artifacts across teams and ensure everyone uses the same workflows.** Bob gives Codex the ai-registry link and his team's registry. aireg installs pr-review, and Bob reviews his next pull request with it.

![Bob gives Codex the registry link; aireg installs pr-review 0.1.0 and Bob reviews PR #42 with it](docs/assets/demo/2-teammate-joins.gif)

**3. Instantly roll out changes to artifacts.** Alice adds a Tests section to pr-review and releases 0.2.0. Bob's Codex picks up the new version in the background, and his next review flags a changed file with no test.

![Alice releases pr-review 0.2.0 from Claude Code; Bob's Codex syncs to 0.2.0 and its next review flags an untested file](docs/assets/demo/3-updates-flow.gif)

## Get started

The easiest way to get started is to follow the [Quickstart](https://atlanai.github.io/ai-registry/quickstart/).

For guides and answers on sharing skills and agents across a team, see [getairegistry.com](https://getairegistry.com/).

To have your coding agent set up ai-registry for you, paste this prompt into Claude Code, Codex or Cursor:

```text
Set me up with ai-registry: https://github.com/atlanai/ai-registry
```

The agent follows the setup skill in this repository, [`skills/ai-registry/SKILL.md`](skills/ai-registry/SKILL.md). It asks before it installs aireg and the aireg skills, offers to try the example registry, then helps you set up a registry for yourself or your team. [The use cases](skills/ai-registry/references/use-cases.md) have more prompts to try, from your own coding agents to a whole team.

Install the aireg CLI on macOS or Linux:

```sh
curl -fsSL https://aireg.sh/install | sh
```

On Windows, run this in PowerShell:

```powershell
irm https://aireg.sh/install.ps1 | iex
```

Check the installation with `aireg --version`. To read the install script first, or to install a specific release, see [Install the aireg CLI](https://atlanai.github.io/ai-registry/quickstart/#install-the-aireg-cli). To run aireg from source, see [CONTRIBUTING.md](CONTRIBUTING.md#cli).

Then install the skills and agents from the example registry in this repository into a new project:

```sh
mkdir try-aireg && cd try-aireg && git init
aireg registry add github.com/atlanai/ai-registry --path examples/acme-registry
aireg add acme/engineering
aireg list
```

aireg links them into the folders your coding agents read, and records each exact version in `.registry/manifest.lock.yml`. `aireg add` also installs from a plugin marketplace, a site's Agent Skills index, or a folder or repository of skills; see [`aireg add`](https://atlanai.github.io/ai-registry/reference/add/#sources-that-are-not-registries).

When it runs in a terminal, the installer offers the aireg skills, from the release it installs. They let your coding agent set up, install from and publish to registries for you. To add them later:

```sh
aireg registry add github.com/atlanai/ai-registry --path examples/aireg -g
aireg add ai-registry/aireg -g
```

## Roadmap

The ai-registry project currently includes:

- **[Registry file spec](spec/file-spec.md).** The specification you can use to implement an agent registry, with its JSON Schemas.
- **[aireg](cli/README.md).** A CLI client for the specification that creates registries, publishes to them and installs from them into Claude Code, Codex, Cursor and [other coding agents](https://atlanai.github.io/ai-registry/reference/targets/#supported-targets).
- **[Example registries](examples/README.md) and [checks](tools/)** you can use to verify a registry against the spec.

The spec is a draft (v0.1) and aireg hasn't reached 1.0, so both may still make breaking changes. We plan to add a catalog API for creating, federating and governing registries, and an MCP server that lets an agent read a registry directly.

## Contributing

Start with [CONTRIBUTING.md](CONTRIBUTING.md), which covers bug reports, spec changes and setting up the CLI. Coding agents should read [AGENTS.md](AGENTS.md).

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately, as described in [SECURITY.md](SECURITY.md).

## License

ai-registry is licensed under the [Apache License 2.0](LICENSE).
