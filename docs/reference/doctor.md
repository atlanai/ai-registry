# aireg doctor

Check that this machine can install artifacts and keep them current.

## Synopsis

```text
aireg doctor
```

## Description

`aireg doctor` checks what aireg needs and lists each check with a mark: `✓` when it passes, `!` for a suggestion, `✗` when it stops aireg from installing, and `i` for information. A suggestion or a problem names the command that deals with it on the line below. It only reads; it changes nothing.

It opens with the versions of aireg, Node.js and git. A missing git or an unsupported Node.js version is listed as a problem instead.
Node.js requires 22.23.4+ on major 22, 24.22.1+ on major 24, or 26.12.1 and later.

| Check | What it reports |
|---|---|
| `git` | Listed only when missing. aireg needs git to read git registries. |
| `gh` | Whether the GitHub CLI is installed. When it is, its sign-in reads private GitHub repositories; otherwise git's own credentials do. |
| `symlinks` | Whether this machine can make symbolic links. Without them, aireg copies artifacts into target folders instead of linking them. |
| `store` | Where aireg keeps its copies of registries. |
| `autostart` | Whether the daemon starts at login, and the command to turn it on. See [`aireg daemon autostart`](daemon.md#aireg-daemon-autostart). |
| `home` | Where aireg keeps its own files. A problem when other users can write to it, since aireg then refuses the credentials stored there. |
| `credentials` | Whether aireg stores any sign-in, and that only you can read the file. |
| `user scope` | Where your user scope is. |
| `aireg skills` | Whether the skills that teach your coding agent to use aireg are installed, and the commands to install them if not. If the skills installed come from another release's tag, such as after aireg updated itself, it shows `!` and the commands that pin them to this release, at the address your user scope declares them from. |
| `telemetry` | Whether aireg sends usage events. An installed aireg checks its release server for updates at most every 15 minutes and installs them, unless `CI` is set or `AIREG_DISABLE_UPDATE_CHECK=1`; a build from source never does. See [Network and privacy](environment.md#network-and-privacy). |
| `updates` | The release channel this aireg updates from and whether a newer one is available, or that it is a build that doesn't update itself. |
| `daemon` | Whether the daemon is running and its version. A problem when it is down while jobs are scheduled, when it does not answer in time, when another program answers at its socket or it cannot be reached, or when it runs another version than this aireg: an older one lacks this version's fixes, and every `aireg job` command from this aireg would replace a newer one. Doctor never starts it, and until `aireg daemon start` can settle it, no fix doctor prints would replace it, but `aireg self update` while it runs a newer version: that brings this aireg up to the latest release and restarts the daemon on it. |
| `jobs` | Each background job's recent runs, read from the run history, so it works with the daemon down. A job is a problem when its last runs failed (`failing`), or when its runs keep putting back what an earlier run installed (`cycling`). One started more than 12 times in the last hour by edits to its folders, its own writes included (`busy`), or whose last run left items needing your attention (`attention`), is a suggestion, as is a disabled job, with `aireg job enable` while no job has a problem. Each names what to run next. A paused or disabled job has no problem, since it doesn't run on its own, and run history written by another aireg version is reported, never changed. |
| `logs` | The folder holding the CLI and daemon logs. See [`aireg logs`](logs.md). |

It ends with `This machine is ready.`, or the number of problems to fix, and how many suggestions it made.

## Options

`doctor` has no options of its own. It takes `--json`.

## JSON output

```json
{"ok": true, "data": {"problems": 0, "checks": [{"name": "autostart", "ok": true, "detail": "off", "fix": "aireg daemon autostart on"}], "adapters": [], "jobs": []}}
```

Each check has its `name`, `ok` and `detail`, and `fix` when a command deals with it. A check's `name` is stable, so a script or a coding agent can match on it; `detail` is for reading. `info` marks one that is only information. `problems` counts the checks that are a problem, and the top-level `ok` is `false` only when aireg can't run here, as the exit status says.

`jobs` lists every background job with what its runs did in the last hour (`runs`, `watch` for those an edit started, `changed`, `failed`), `failing` for how many runs in a row failed, `last`, the newest run that was not canceled or cut off, as [`aireg job runs`](job.md#aireg-job-runs) shows it, and `reason`, why it failed as the daemon logged it. A job with a `problem` (`failing`, `cycling`, `busy` or `attention`) has a `fix`: `aireg auth login` and `aireg job start` when the registry refused the sign-in and its adapter keeps one, otherwise `aireg job runs` for its last run, which shows what that run touched (for `busy`, the job's recent runs instead), and for `failing` also `aireg logs` for what the daemon logged about it. Until `aireg daemon start` can settle the daemon, a fix keeps only its `aireg logs` part, and a job left with none has no `fix`. Nothing here includes credentials or file contents.

## Exit status

- `0`: aireg can run here. A problem other than a missing git or an old Node.js still exits 0; check `problems` in the JSON.
- `1`: git is missing, or Node.js is too old.
- `2`: an argument was given.

## Examples

Check this machine before installing:

```bash
aireg doctor
```

## See also

[`aireg targets`](targets.md), [`aireg logs`](logs.md), [CLI reference](index.md)
