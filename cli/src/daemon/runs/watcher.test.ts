import { EventEmitter } from "node:events";
import { mkdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, vi } from "vitest";
import { scopeSteps } from "#core/config/jobs.ts";
import type { Job, RegistryConfig, Step } from "#core/config/model.ts";
import type { StepContribution } from "#core/host/extend.ts";
import { cacheDir, registryDir, roots } from "#core/store/paths.ts";
import { homeTest as test } from "#test/kit/fixtures.ts";
import {
  JobWatcher,
  LINK_RESCAN_MS,
  MAX_WAIT_MS,
  QUIET_MS,
  REARM_MS,
  SETTLE_MS,
  type WatchFolder,
  watchedFolders,
} from "./watcher.ts";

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

const FAKE_TIMERS: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
};

afterEach(() => {
  vi.useRealTimers();
});

describe("JobWatcher", () => {
  test("reports a change once the folder has been quiet for a few seconds", async ({ tmp }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { watcher, changed, open } = setup({ job_a: [tmp] });
    await watcher.sync(config([job("job_a")]));
    const [root] = open();
    expect(root).toMatchObject({ path: await realpath(tmp), recursive: true });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    root?.emit("my-skill/SKILL.md");
    await vi.advanceTimersByTimeAsync(2_000);
    const before = performance.now();
    root?.emit("my-skill/SKILL.md");
    await vi.advanceTimersByTimeAsync(QUIET_MS - 1);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(changed).toHaveBeenCalledOnce();
    // On the monotonic clock, at the last change rather than when it settled.
    expect(changed.mock.calls[0]?.[0]).toBe("job_a");
    expect(changed.mock.calls[0]?.[1]).toBeGreaterThanOrEqual(before);
    expect(changed.mock.calls[0]?.[1]).toBeLessThan(performance.now());
    watcher.stop();
  });

  test("still waits for quiet when the wall clock jumps mid-burst", async ({ tmp }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { watcher, changed, open } = setup({ job_a: [tmp] });
    await watcher.sync(config([job("job_a")]));
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    open()[0]?.emit("my-skill/SKILL.md");
    vi.setSystemTime(Date.now() + 3_600_000);
    open()[0]?.emit("my-skill/SKILL.md");
    await vi.advanceTimersByTimeAsync(QUIET_MS - 1);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(changed).toHaveBeenCalledOnce();
    watcher.stop();
  });

  test("reports a folder that never goes quiet no later than the burst's limit", async ({
    tmp,
  }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { watcher, changed, open } = setup({ job_a: [tmp] });
    await watcher.sync(config([job("job_a")]));
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    for (let elapsed = 0; elapsed < MAX_WAIT_MS; elapsed += 1_000) {
      open()[0]?.emit("my-skill/notes.md");
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(changed).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  test("ignores what the watch replays as it starts", async ({ tmp }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { watcher, changed, open } = setup({ job_a: [tmp] });
    await watcher.sync(config([job("job_a")]));

    open()[0]?.emit("my-skill/SKILL.md");
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    expect(changed).not.toHaveBeenCalled();
    watcher.stop();
  });

  test("ignores editor, operating system and git noise, in linked folders too", async ({ tmp }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const skills = join(tmp, "skills");
    const elsewhere = join(tmp, "elsewhere");
    await mkdir(skills);
    await mkdir(elsewhere);
    await symlink(elsewhere, join(skills, "linked"), "junction");
    const { watcher, changed, at } = setup({ job_a: [skills] });
    await watcher.sync(config([job("job_a")]));
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    const root = at(await realpath(skills));
    const link = at(await realpath(elsewhere));

    for (const name of [".DS_Store", "s/.SKILL.md.swp", "s/SKILL.md~", "s/.git/index", "4913"]) {
      root?.emit(name);
      link?.emit(name);
    }
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    expect(changed).not.toHaveBeenCalled();

    link?.emit("SKILL.md");
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    expect(changed).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  test("waits on the nearest parent for a folder that does not exist yet", async ({ tmp }) => {
    const wanted = join(tmp, "agent", "skills");
    const { watcher, changed, open } = setup({ job_a: [wanted] });
    await watcher.sync(config([job("job_a")]));
    expect(open()).toMatchObject([{ path: tmp, recursive: false }]);

    await mkdir(join(tmp, "agent"));
    open()[0]?.emit("agent");
    await vi.waitFor(() => expect(open()).toMatchObject([{ path: join(tmp, "agent") }]));

    await mkdir(wanted);
    const real = await realpath(wanted);
    open()[0]?.emit("skills");
    await vi.waitFor(() => expect(open()).toMatchObject([{ path: real, recursive: true }]));
    // It may have arrived with skills in it.
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    watcher.stop();
  });

  test("watches a folder replaced under it again, though no event said so", async ({ tmp }) => {
    const skills = join(tmp, "skills");
    await mkdir(skills);
    const { watcher, changed, open, opened } = setup({ job_a: [skills] });
    await watcher.sync(config([job("job_a")]));
    await watcher.check();
    await new Promise((resolve) => setImmediate(resolve));
    expect(opened).toHaveLength(1);

    // Moved aside rather than deleted, so the new folder cannot reuse its inode.
    await rename(skills, join(tmp, "old"));
    await mkdir(skills);
    await watcher.check();

    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[0]?.closed).toBe(true);
    expect(open()).toMatchObject([{ path: await realpath(skills), recursive: true }]);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    watcher.stop();
  });

  test("watches a folder deleted and made again, though it looks the same", async ({ tmp }) => {
    const skills = join(tmp, "skills");
    await mkdir(skills);
    const { watcher, changed, open, opened } = setup({ job_a: [skills] });
    await watcher.sync(config([job("job_a")]));
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    // ext4 may hand the new folder the old inode, so only the event says it was replaced.
    await rm(skills, { recursive: true });
    await mkdir(skills);
    open()[0]?.emit("skills");

    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[0]?.closed).toBe(true);
    expect(open()).toMatchObject([{ path: await realpath(skills), recursive: true }]);
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 10_000 });
    watcher.stop();
  });

  test("moves to the parent at once when the folder's deletion fails its watch", async ({
    tmp,
  }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const skills = join(tmp, "skills");
    await mkdir(skills);
    const { watcher, open, warn } = setup({ job_a: [skills] });
    await watcher.sync(config([job("job_a")]));

    // What Windows reports for a watched folder that is deleted.
    await rm(skills, { recursive: true });
    open()[0]?.fail(new Error("EPERM: operation not permitted"));
    await vi.waitFor(() => expect(open()).toMatchObject([{ path: tmp, recursive: false }]));
    expect(warn).not.toHaveBeenCalled();

    await mkdir(skills);
    await watcher.check();
    const real = await realpath(skills);
    await vi.waitFor(() => expect(open()).toMatchObject([{ path: real, recursive: true }]));
    watcher.stop();
  });

  test("watches a linked folder again once its target is replaced", async ({ tmp }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const skills = join(tmp, "skills");
    const elsewhere = join(tmp, "elsewhere");
    await mkdir(skills);
    await mkdir(elsewhere);
    await symlink(elsewhere, join(skills, "linked"), "junction");
    const { watcher, opened, open } = setup({ job_a: [skills] });
    await watcher.sync(config([job("job_a")]));
    const target = await realpath(elsewhere);
    const first = opened.find(({ path }) => path === target);

    await rename(elsewhere, join(tmp, "old"));
    await mkdir(elsewhere);
    await watcher.check();
    expect(first?.closed).toBe(false);

    await vi.advanceTimersByTimeAsync(LINK_RESCAN_MS);
    await watcher.check();
    await vi.waitFor(() => expect(first?.closed).toBe(true));
    await vi.waitFor(() => expect(open().map(({ path }) => path)).toContain(target));
    watcher.stop();
  });

  test("opens every watch afresh now and then without reporting a change", async ({ tmp }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { watcher, changed, opened, open } = setup({ job_a: [tmp] });
    await watcher.sync(config([job("job_a")]));
    await vi.advanceTimersByTimeAsync(REARM_MS - 1);
    await watcher.check();
    expect(opened).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await watcher.check();
    expect(opened).toHaveLength(2);
    expect(opened[0]?.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    expect(changed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    open()[0]?.emit("my-skill/SKILL.md");
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    expect(changed).toHaveBeenCalledOnce();
    watcher.stop();
  });

  test("follows a link re-pointed without any event within the rescan period", async ({ tmp }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const skills = join(tmp, "skills");
    const one = join(tmp, "one");
    const two = join(tmp, "two");
    await Promise.all([mkdir(skills), mkdir(one), mkdir(two)]);
    await symlink(one, join(skills, "linked"), "junction");
    const { watcher, open } = setup({ job_a: [skills] });
    await watcher.sync(config([job("job_a")]));
    const paths = () => open().map(({ path }) => path);
    const [realOne, realTwo] = [await realpath(one), await realpath(two)];
    expect(paths()).toContain(realOne);

    await rm(join(skills, "linked"));
    await symlink(two, join(skills, "linked"), "junction");
    await vi.advanceTimersByTimeAsync(LINK_RESCAN_MS - 1_000);
    await watcher.check();
    expect(paths()).toContain(realOne);

    await vi.advanceTimersByTimeAsync(1_000);
    await watcher.check();
    await vi.waitFor(() => expect(paths()).toContain(realTwo));
    expect(paths()).not.toContain(realOne);
    watcher.stop();
  });

  test("looks at the folder once for a burst of events", async ({ tmp }) => {
    const skills = join(tmp, "skills");
    const elsewhere = join(tmp, "elsewhere");
    await mkdir(skills);
    await mkdir(elsewhere);
    const { watcher, opened, open } = setup({ job_a: [skills] });
    await watcher.sync(config([job("job_a")]));
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    expect(opened).toHaveLength(1);

    await symlink(elsewhere, join(skills, "linked"), "junction");
    for (let event = 0; event < 50; event += 1) open()[0]?.emit("linked");

    await vi.waitFor(() => expect(open()).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The folder and its link, opened once each again.
    expect(opened).toHaveLength(3);
    watcher.stop();
  });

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

  test("shares a folder between jobs and stops watching it once none asks", async ({ tmp }) => {
    const { watcher, open, opened } = setup({ job_a: [tmp], job_b: [tmp] });
    await watcher.sync(config([job("job_a"), job("job_b")]));
    expect(open()).toHaveLength(1);

    await watcher.sync(config([job("job_a"), job("job_b", false)]));
    expect(open()).toHaveLength(1);

    await watcher.sync(config([]));
    expect(open()).toEqual([]);

    await watcher.sync(config([job("job_a")], true));
    expect(open()).toEqual([]);
    await watcher.sync(config([job("job_a")]));
    expect(open()).toHaveLength(1);
    watcher.stop();
    expect(opened.every(({ closed }) => closed)).toBe(true);
  });

  test("does not report a job removed while its change settled", async ({ tmp }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { watcher, changed, open } = setup({ job_a: [tmp] });
    await watcher.sync(config([job("job_a")]));
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    open()[0]?.emit("my-skill/SKILL.md");
    await watcher.sync(config([]));

    await vi.advanceTimersByTimeAsync(MAX_WAIT_MS);
    expect(changed).not.toHaveBeenCalled();
  });

  test("retries a failed watch on a growing backoff", async ({ tmp }) => {
    vi.useFakeTimers(FAKE_TIMERS);
    const { watcher, open, warn } = setup({ job_a: [tmp] });
    await watcher.sync(config([job("job_a")]));

    open()[0]?.fail(new Error("too many open files"));
    expect(open()).toEqual([]);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(open()).toHaveLength(1));

    open()[0]?.fail(new Error("too many open files"));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(open()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(open()).toHaveLength(1));
    watcher.stop();
  });

  test("leaves out a linked folder it cannot watch, keeping the folder's own", async ({ tmp }) => {
    const skills = join(tmp, "skills");
    const elsewhere = join(tmp, "elsewhere");
    await mkdir(skills);
    await mkdir(elsewhere);
    await symlink(elsewhere, join(skills, "linked"), "junction");
    const { watcher, warn, at } = setup({ job_a: [skills] });
    await watcher.sync(config([job("job_a")]));

    at(await realpath(elsewhere))?.fail(new Error("permission denied"));
    expect(at(await realpath(elsewhere))).toBeUndefined();
    expect(at(await realpath(skills))).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
    watcher.stop();
  });
});

describe("JobWatcher with a watch per folder", () => {
  test("watches each folder on its own, leaving out git's and packages'", async ({ tmp }) => {
    const skills = join(tmp, "skills");
    for (const folder of ["lint/references", "lint/.git/objects", "app/node_modules/x"]) {
      await mkdir(join(skills, folder), { recursive: true });
    }
    const { watcher, open } = setup({ job_a: [skills] }, false);
    await watcher.sync(config([job("job_a")]));
    const real = await realpath(skills);

    await vi.waitFor(() => expect(open()).toHaveLength(4));
    expect(open().map(({ path, recursive }) => [path, recursive])).toEqual(
      [real, join(real, "app"), join(real, "lint"), join(real, "lint", "references")].map(
        (path) => [path, false],
      ),
    );
    watcher.stop();
  });

  test("watches a folder made later, and reports its edits as the tree's", async ({ tmp }) => {
    const skills = join(tmp, "skills");
    await mkdir(skills);
    const { watcher, open, at, changed } = setup({ job_a: [skills] }, false);
    await watcher.sync(config([job("job_a")]));
    const real = await realpath(skills);
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    await mkdir(join(skills, "lint"));
    at(real)?.emit("lint", "rename");
    await vi.waitFor(() => expect(at(join(real, "lint"))).toBeDefined());
    at(join(real, "lint"))?.emit("SKILL.md", "change");

    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 10_000 });
    expect(open()).toHaveLength(2);
    watcher.stop();
  });

  test("leaves out a folder it cannot watch, keeping the rest", async ({ tmp }) => {
    const skills = join(tmp, "skills");
    await mkdir(join(skills, "locked"), { recursive: true });
    await mkdir(join(skills, "open"));
    const fake = fakeWatch();
    const warn = vi.fn();
    const log = { warn, child: () => log } as never;
    const watcher = new JobWatcher(() => {}, {
      log,
      recursive: false,
      folders: async () => [skills],
      watch: (path, recursive, changed) => {
        if (path.endsWith("locked")) throw new Error("EACCES: permission denied");
        return fake.watch(path, recursive, changed);
      },
    });
    await watcher.sync(config([job("job_a")]));
    const real = await realpath(skills);

    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(fake.open().map(({ path }) => path)).toEqual([real, join(real, "open")]);
    watcher.stop();
  });
});

describe("watchedFolders", () => {
  const step = (name: string, kind: string): Step => ({
    name,
    kind,
    needs: [],
    select: [],
    policy: "on",
    extra: {},
  });
  const account = { id: "acc_demo", registry: "personal" };

  test("keeps absolute folders once each, and warns about the rest", async () => {
    const contributions: Record<string, StepContribution> = {
      mine: {
        kind: "mine",
        run: async () => ({}) as never,
        watch: (_step, { id }) => [`/b/${id}`, "~/skills", "relative", "/a/x/../y", `/b/${id}`],
      },
      broken: {
        kind: "broken",
        run: async () => ({}) as never,
        watch: () => {
          throw new Error("no folders");
        },
      },
    };
    const asked: string[] = [];
    const warned: string[] = [];
    const folders = await watchedFolders(
      {
        ...job("job_a"),
        steps: [step("a", "mine"), step("b", "broken"), { ...step("c", "pull"), root: "/p" }],
      },
      account,
      (_key, message) => warned.push(message),
      async (kind) => {
        asked.push(kind);
        return contributions[kind];
      },
    );

    expect(folders).toEqual([resolve("/a/y"), resolve("/b/acc_demo")]);
    expect(asked).toEqual(["mine", "broken"]);
    expect(warned).toEqual([
      "watched folder is not absolute",
      "watched folder is not absolute",
      "step could not name its watched folders",
    ]);
  });

  test("watches the copies an artifacts job installed only while it publishes their edits", async ({
    tmp,
  }) => {
    const project = join(tmp, "project");
    const syncing = (publish: "on" | "report" | "off") => ({
      ...job("job_a"),
      steps: scopeSteps(project, { pull: "on", publish, delete: "report" }),
    });
    const none = async () => undefined;

    expect(await watchedFolders(syncing("on"), account, vi.fn(), none)).toEqual([
      registryDir(roots("project", project), "personal"),
    ]);
    for (const publish of ["report", "off"] as const) {
      expect(await watchedFolders(syncing(publish), account, vi.fn(), none)).toEqual([]);
    }
  });

  test("are warned about once each, not at every config change", async () => {
    const warn = vi.fn();
    const log = { warn, child: () => log } as never;
    const watcher = new JobWatcher(() => {}, {
      log,
      watch: fakeWatch().watch,
      folders: async (_job, _account, warnOnce) => {
        warnOnce("job_a\0mine\0relative", "watched folder is not absolute", {});
        return [];
      },
    });
    await watcher.sync(config([job("job_a")]));
    await watcher.sync(config([job("job_a")]));
    expect(warn).toHaveBeenCalledTimes(1);
    watcher.stop();
  });
});
