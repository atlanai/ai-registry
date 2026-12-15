import { EventEmitter } from "node:events";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";
import { scopeSteps } from "#core/config/jobs.ts";
import type { Job, RegistryConfig } from "#core/config/model.ts";
import { cacheDir, roots } from "#core/store/paths.ts";
import { homeTest as test } from "#test/kit/fixtures.ts";
import { JobWatcher, type WatchFolder, watchedFolders } from "./watcher.ts";

interface Opened {
  path: string;
  recursive: boolean;
  closed: boolean;
  emit(filename: string | null, event?: string): void;
  fail(error: Error): void;
}

/** Stands in for fs.watch, so a test says exactly what the operating system reported. */
function fakeWatch() {
  const opened: Opened[] = [];
  const watch: WatchFolder = (path, recursive, changed) => {
    const emitter = new EventEmitter();
    const entry: Opened = {
      path,
      recursive,
      closed: false,
      emit: (filename, event) => {
        if (!entry.closed) changed(filename, event);
      },
      fail: (error) => emitter.emit("error", error),
    };
    opened.push(entry);
    return Object.assign(emitter, {
      close: () => {
        entry.closed = true;
      },
    }) as unknown as ReturnType<WatchFolder>;
  };
  const open = () => opened.filter(({ closed }) => !closed);
  return { watch, opened, open, at: (path: string) => open().find((each) => each.path === path) };
}

function job(id: string, enabled = true): Job {
  return { id, account: "acc_demo", schedule: { every: 300, enabled }, steps: [] };
}

function config(jobs: Job[], paused = false): RegistryConfig {
  return {
    schemaVersion: 1,
    revision: 0,
    paused,
    telemetry: true,
    defaults: {},
    adapters: {},
    accounts: [{ id: "acc_demo", registry: "personal" }],
    jobs,
    hooks: [],
  };
}

function setup(folders: Record<string, readonly string[]>, recursive = true) {
  const fake = fakeWatch();
  const changed = vi.fn();
  const warn = vi.fn();
  const log = { warn, child: () => log } as never;
  const watcher = new JobWatcher(changed, {
    log,
    watch: fake.watch,
    recursive,
    folders: async ({ id }) => folders[id] ?? [],
  });
  return { ...fake, changed, warn, watcher };
}

describe("JobWatcher", () => {
  test("follows no link into aireg's own store or cache", async ({ tmp }) => {
    const skills = join(tmp, "skills");
    const elsewhere = join(tmp, "elsewhere");
    const installed = join(roots("user", tmp).artifacts, "personal", "lint");
    const cached = join(cacheDir(), "git", "lint");
    const project = join(tmp, "project", ".registry", "artifacts", "mkt", "review");
    for (const folder of [skills, elsewhere, installed, cached, project]) {
      await mkdir(folder, { recursive: true });
    }
    await symlink(elsewhere, join(skills, "mine"), "junction");
    await symlink(installed, join(skills, "lint"), "junction");
    await symlink(cached, join(skills, "cached"), "junction");
    await symlink(project, join(skills, "review"), "junction");
    const { watcher, open } = setup({ job_a: [skills] });
    await watcher.sync(config([job("job_a")]));

    expect(open().map(({ path }) => path)).toEqual([
      await realpath(skills),
      await realpath(elsewhere),
    ]);
    watcher.stop();
  });
});

describe("watchedFolders", () => {
  const account = { id: "acc_demo", registry: "personal" };

  test("leaves a job's own installed copies alone, whatever it publishes", async ({ tmp }) => {
    const project = join(tmp, "project");
    const none = async () => undefined;
    for (const publish of ["on", "report", "off"] as const) {
      const syncing = {
        ...job("job_a"),
        steps: scopeSteps(project, { pull: "on", publish, delete: "report" }),
      };
      expect(await watchedFolders(syncing, account, vi.fn(), none)).toEqual([]);
    }
  });
});
