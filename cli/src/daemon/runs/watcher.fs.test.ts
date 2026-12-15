import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, vi } from "vitest";
import type { RegistryConfig } from "#core/config/model.ts";
import { test } from "#test/kit/fixtures.ts";
import { JobWatcher, SETTLE_MS } from "./watcher.ts";

const CONFIG: RegistryConfig = {
  schemaVersion: 1,
  revision: 0,
  paused: false,
  telemetry: true,
  defaults: {},
  adapters: {},
  accounts: [{ id: "acc_demo", registry: "personal" }],
  jobs: [{ id: "job_a", account: "acc_demo", schedule: { every: 300, enabled: true }, steps: [] }],
  hooks: [],
};

const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS * 2));

/** Through the operating system's own watch, so each platform CI runs on proves it reports. */
// Node on Linux never takes the recursive path: its recursive watch throws on unreadable folders.
// Concurrent: each waits out the watcher's real quiet window, and each has its own folder.
describe.concurrent.each(
  [
    { how: "one recursive watch", recursive: true },
    { how: "a watch per folder", recursive: false },
  ].filter(({ recursive }) => !recursive || process.platform !== "linux"),
)("JobWatcher on a real folder, with $how", ({ recursive }) => {
  test("keeps reporting once the folder is replaced", async ({ tmp, expect, onTestFinished }) => {
    const skills = join(tmp, "skills");
    await mkdir(skills);
    const changed = vi.fn();
    const watcher = new JobWatcher(changed, { recursive, folders: async () => [skills] });
    onTestFinished(() => watcher.stop());
    await watcher.sync(CONFIG);
    await settle();

    // The scheduler does this every tick; a watch may never report the folder going.
    const ticks = setInterval(() => void watcher.check(), 100);
    onTestFinished(() => clearInterval(ticks));
    await rename(skills, join(tmp, "old"));
    await mkdir(skills);
    // Re-armed, it reports the folder as changed, since it may have arrived with contents.
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 20_000 });
    await settle();
    changed.mockClear();

    await writeFile(join(skills, "SKILL.md"), "# new\n");

    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 20_000 });
  });

  test("reports an edit in a folder made after the watch began", async ({
    tmp,
    expect,
    onTestFinished,
  }) => {
    const skills = join(tmp, "skills");
    await mkdir(skills);
    const changed = vi.fn();
    const watcher = new JobWatcher(changed, { recursive, folders: async () => [skills] });
    onTestFinished(() => watcher.stop());
    await watcher.sync(CONFIG);
    await settle();

    await mkdir(join(skills, "new-skill", "references"), { recursive: true });
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 20_000 });
    changed.mockClear();
    await settle();
    await writeFile(join(skills, "new-skill", "references", "notes.md"), "# notes\n");

    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 20_000 });
  });
});
