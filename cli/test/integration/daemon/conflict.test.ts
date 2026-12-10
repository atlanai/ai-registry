import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, vi } from "vitest";
import { emptyRegistryConfig } from "#core/config/model.ts";
import { writeConfig } from "#core/config/repository.ts";
import { RunEventType } from "#core/run/model.ts";
import type { RpcClient } from "#daemon/rpc/client.ts";
import { RpcErrorCode } from "#daemon/rpc/codes.ts";
import {
  ADAPTER,
  declareUserRegistry,
  ENDPOINT,
  finished,
  jobStatus,
  NAMESPACE,
  publishUpstream,
  testClient,
} from "#test/kit/daemon.ts";
import { test as base } from "#test/kit/fixtures.ts";
import { projected } from "#test/kit/target.ts";

const WATCH = "watch_dev";
const SKILL = "quality-check";
const CLIENT = testClient("conflict_test");

const BASE_BODY = "Establish the timeline first.";
const UPSTREAM_BODY = "Name the risk before the fix.";
const LOCAL_BODY = "Stop at the first real defect.";

function upstreamDir(remote: string): string {
  return join(remote, NAMESPACE, "skill", SKILL);
}

function stagedDir(project: string): string {
  return dirname(projected(project, SKILL));
}

async function editLocally(project: string, body: string): Promise<void> {
  await writeFile(
    join(stagedDir(project), "SKILL.md"),
    `---\nname: ${SKILL}\ndescription: Reviews a change.\n---\n\n${body}\n`,
  );
}

interface Environment {
  project: string;
  remote: string;
  client: RpcClient;
}

function createJob(client: RpcClient, project: string, revision: number, policy?: object) {
  return client.request("job.create", {
    expectedRevision: revision,
    root: project,
    scope: "project",
    registry: "personal",
    address: ENDPOINT,
    adapter: "dev",
    config: { namespace: NAMESPACE },
    name: WATCH,
    intervalSeconds: 3600,
    ...(policy === undefined ? {} : { policy }),
  });
}

/** A job whose one artifact is installed and settled, ready to be pulled apart. */
const test = base.extend("setup", async ({ tmp, home, project, daemon }): Promise<Environment> => {
  const remote = join(tmp, "remote");
  await publishUpstream(remote, SKILL, BASE_BODY);
  vi.stubEnv("AIREG_DEV_REMOTE", remote);
  await declareUserRegistry(home.scope);
  await writeConfig({ ...emptyRegistryConfig(), adapters: { dev: ADAPTER } }, 0);

  const { client } = await daemon.start(CLIENT);
  await client.request("account.login", { registry: "personal" });
  const before = await client.request("state.snapshot", {});
  await createJob(client, project, before.config.revision);
  // Synced now, not on the scheduler's next tick: a run it already started is joined,
  // and with a run on record the job is not due again for an hour.
  const { run } = await client.request("run.start", { jobId: WATCH, mode: "sync" });
  await finished(client, run.id);
  return { project, remote, client };
});

/** Both sides move, which is the only thing that never reconciles itself. */
async function diverge(project: string, remote: string): Promise<void> {
  await publishUpstream(remote, SKILL, UPSTREAM_BODY);
  await editLocally(project, LOCAL_BODY);
}

describe("conflict methods", () => {
  test("takes the registry's copy for `theirs` and settles the artifact", async ({ setup }) => {
    await diverge(setup.project, setup.remote);
    const { run } = await setup.client.request("conflict.resolve", {
      jobId: WATCH,
      name: SKILL,
      resolution: "theirs",
    });
    expect((await finished(setup.client, run.id)).state).toBe("succeeded");

    const { events } = await setup.client.request("run.events", { runId: run.id });
    expect(events.find((event) => event.eventType === RunEventType.ItemSettled)).toMatchObject({
      artifact: SKILL,
      kind: "skill",
      disposition: "conflict",
      operation: "pull",
      outcome: "changed",
    });

    const staged = await readFile(join(stagedDir(setup.project), "SKILL.md"), "utf8");
    expect(staged).toContain(UPSTREAM_BODY);
    const settled = await jobStatus(WATCH);
    expect(settled.artifacts).toEqual([
      expect.objectContaining({ name: SKILL, disposition: "synced", operation: "none" }),
    ]);
  });

  test("publishes this project's copy as a new version for `mine`", async ({ setup }) => {
    await diverge(setup.project, setup.remote);
    const before = JSON.parse(await readFile(join(upstreamDir(setup.remote), "meta.json"), "utf8"));
    const { run } = await setup.client.request("conflict.resolve", {
      jobId: WATCH,
      name: SKILL,
      resolution: "mine",
    });
    expect((await finished(setup.client, run.id)).state).toBe("succeeded");

    const upstream = await readFile(join(upstreamDir(setup.remote), "SKILL.md"), "utf8");
    expect(upstream).toContain(LOCAL_BODY);
    const after = JSON.parse(await readFile(join(upstreamDir(setup.remote), "meta.json"), "utf8"));
    expect(after.version).toEqual(expect.any(String));
    expect(after.version).not.toBe(before.version);

    const settled = await jobStatus(WATCH);
    expect(settled.artifacts).toEqual([
      expect.objectContaining({ name: SKILL, disposition: "synced", operation: "none" }),
    ]);
  });

  test("publishes only the kind waiting on `mine`, not an agent of the same name", async ({
    setup,
  }) => {
    await diverge(setup.project, setup.remote);
    const agents = join(setup.project, ".claude", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(
      join(agents, `${SKILL}.md`),
      `---\nname: ${SKILL}\ndescription: An agent.\n---\n`,
    );

    const { run } = await setup.client.request("conflict.resolve", {
      jobId: WATCH,
      name: SKILL,
      resolution: "mine",
    });
    expect((await finished(setup.client, run.id)).state).toBe("succeeded");

    expect(existsSync(join(setup.remote, NAMESPACE, "agent", SKILL))).toBe(false);
    expect(await readFile(join(upstreamDir(setup.remote), "SKILL.md"), "utf8")).toContain(
      LOCAL_BODY,
    );
  });

  test("refuses to resolve an artifact that is not waiting on a decision", async ({ setup }) => {
    const refused = await setup.client
      .request("conflict.resolve", {
        jobId: WATCH,
        name: SKILL,
        resolution: "theirs",
      })
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: RpcErrorCode.InvalidParams });
  });
});

describe("a job with supersede on", () => {
  test("publishes a copy edited on both sides as a new version, and settles it", async ({
    setup,
  }) => {
    await diverge(setup.project, setup.remote);
    const meta = join(upstreamDir(setup.remote), "meta.json");
    const before = JSON.parse(await readFile(meta, "utf8"));
    const { config } = await setup.client.request("state.snapshot", {});
    await createJob(setup.client, setup.project, config.revision, {
      pull: "on",
      publish: "on",
      delete: "report",
      supersede: "on",
    });

    const { run } = await setup.client.request("run.start", { jobId: WATCH, mode: "sync" });
    expect((await finished(setup.client, run.id)).state).toBe("succeeded");
    const { events } = await setup.client.request("run.events", { runId: run.id });
    expect(events.find((event) => event.eventType === RunEventType.ItemSettled)).toMatchObject({
      artifact: SKILL,
      disposition: "conflict",
      operation: "publish",
      outcome: "changed",
    });
    expect(await readFile(join(upstreamDir(setup.remote), "SKILL.md"), "utf8")).toContain(
      LOCAL_BODY,
    );
    expect(JSON.parse(await readFile(meta, "utf8")).version).not.toBe(before.version);
    expect((await jobStatus(WATCH)).artifacts).toEqual([
      expect.objectContaining({ name: SKILL, disposition: "synced", operation: "none" }),
    ]);
  });
});
