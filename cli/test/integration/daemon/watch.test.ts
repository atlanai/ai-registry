import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";
import { emptyRegistryConfig } from "#core/config/model.ts";
import { writeConfig } from "#core/config/repository.ts";
import type { RunRecord } from "#core/run/model.ts";
import type { RpcClient } from "#daemon/rpc/client.ts";
import { QUIET_MS } from "#daemon/runs/watcher.ts";
import {
  ADAPTER,
  declareUserRegistry,
  ENDPOINT,
  finished,
  NAMESPACE,
  publishUpstream,
  terminal,
  testClient,
} from "#test/kit/daemon.ts";
import { test } from "#test/kit/fixtures.ts";
import { projected } from "#test/kit/target.ts";

const JOB = "watch_dev";
const SKILL = "quality-check";
const EDITED = "Stop at the first real defect.";

const runsOf = async (client: RpcClient): Promise<RunRecord[]> =>
  (await client.request("run.list", { jobId: JOB, limit: 50 })).runs;

describe("a job that publishes the copies it installed", () => {
  test("runs soon after one is edited, and not again on its own writes", async ({
    tmp,
    home,
    project,
    daemon,
  }) => {
    const remote = join(tmp, "remote");
    await publishUpstream(remote, SKILL, "Establish the timeline first.");
    vi.stubEnv("AIREG_DEV_REMOTE", remote);
    await declareUserRegistry(home.scope);
    await writeConfig({ ...emptyRegistryConfig(), adapters: { dev: ADAPTER } }, 0);

    const { client } = await daemon.start(testClient("watch_test"));
    await client.request("account.login", { registry: "personal" });
    const { config } = await client.request("state.snapshot", {});
    await client.request("job.create", {
      expectedRevision: config.revision,
      root: project,
      scope: "project",
      registry: "personal",
      address: ENDPOINT,
      adapter: "dev",
      config: { namespace: NAMESPACE },
      name: JOB,
      // Never due in this test, so every run after the first is one a watch started.
      intervalSeconds: 3600,
      policy: { pull: "on", publish: "on", delete: "report" },
    });
    const { run } = await client.request("run.start", { jobId: JOB, mode: "sync" });
    await finished(client, run.id);

    // Through the target folder's link, where a person edits it.
    const installed = projected(project, SKILL);
    const upstream = join(remote, NAMESPACE, "skill", SKILL, "SKILL.md");
    const edit = () =>
      writeFile(
        installed,
        `---\nname: ${SKILL}\ndescription: Reviews a change.\n---\n\n${EDITED}\n`,
      );
    // Saved again until the watch, armed on the scheduler's next tick, has seen it.
    await vi.waitFor(
      async () => {
        if ((await readFile(upstream, "utf8")).includes(EDITED)) return;
        await edit();
        throw new Error("not published yet");
      },
      { timeout: 30_000, interval: QUIET_MS + 2_000 },
    );
    const settled = () =>
      vi.waitFor(
        async () => {
          const runs = await runsOf(client);
          if (!runs.every(terminal)) throw new Error("a run is going");
          return runs;
        },
        { timeout: 30_000, interval: 100 },
      );
    const published = (await settled()).find((each) => each.counts.changed > 0);
    expect(published?.trigger).toBe("watch");

    // The publish's own writes start at most one more run, which changes nothing; the wait
    // leaves room for two.
    await new Promise((done) => setTimeout(done, 2 * (QUIET_MS + 2_000)));
    const after = await settled();
    const since = after.filter((each) => (each.startedAtMs ?? 0) > (published?.startedAtMs ?? 0));
    expect(since.length).toBeLessThanOrEqual(1);
    expect(since.every((each) => each.counts.changed === 0)).toBe(true);
  }, 90_000);
});
