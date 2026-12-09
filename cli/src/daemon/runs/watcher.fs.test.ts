import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, onTestFinished, vi } from "vitest";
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
describe("JobWatcher on a real folder", () => {
  test("reports an edit in a nested folder", async ({ tmp }) => {
    const skills = join(tmp, "skills");
    await mkdir(join(skills, "my-skill"), { recursive: true });
    const changed = vi.fn();
    const watcher = new JobWatcher(changed, { folders: async () => [skills] });
    onTestFinished(() => watcher.stop());
    await watcher.sync(CONFIG);
    await settle();

    await writeFile(join(skills, "my-skill", "SKILL.md"), "# edited\n");

    await vi.waitFor(() => expect(changed).toHaveBeenCalledWith("job_a", expect.any(Number)), {
      timeout: 20_000,
    });
  });

  test("keeps reporting once the folder is replaced", async ({ tmp }) => {
    const skills = join(tmp, "skills");
    await mkdir(skills);
    const changed = vi.fn();
    const watcher = new JobWatcher(changed, { folders: async () => [skills] });
    onTestFinished(() => watcher.stop());
    await watcher.sync(CONFIG);
    await settle();

    // The scheduler does this every tick; a watch may never report the folder going.
    const ticks = setInterval(() => watcher.check(), 100);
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
});
