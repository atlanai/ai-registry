import { rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";
import { emptyRegistryConfig } from "#core/config/model.ts";
import { writeConfig } from "#core/config/repository.ts";
import { type RunEvent, RunEventType, type RunRecord } from "#core/run/model.ts";
import type { RpcClient } from "#daemon/rpc/client.ts";
import {
  ADAPTER,
  declareUserRegistry,
  ENDPOINT,
  finished,
  NAMESPACE,
  publishUpstream,
  testClient,
} from "#test/kit/daemon.ts";
import { test as base } from "#test/kit/fixtures.ts";
import { projected } from "#test/kit/target.ts";

const JOB = "watch_dev";
const FLAKY = "flaky-check";
const STEADY = "steady-check";
const BODY = "Read the diff first.";

interface Environment {
  project: string;
  remote: string;
  client: RpcClient;
}

interface Ran {
  run: RunRecord;
  items: Map<string, RunEvent>;
}

function createJob(client: RpcClient, project: string, revision: number, every = 3600) {
  return client.request("job.create", {
    expectedRevision: revision,
    root: project,
    scope: "project",
    registry: "personal",
    address: ENDPOINT,
    adapter: "dev",
    config: { namespace: NAMESPACE },
    name: JOB,
    intervalSeconds: every,
  });
}

/** Both skills installed by the job's first run, from a registry that says what it deleted. */
const test = base.extend("setup", async ({ tmp, home, project, daemon }): Promise<Environment> => {
  const remote = join(tmp, "remote");
  await publishUpstream(remote, FLAKY, BODY);
  await publishUpstream(remote, STEADY, BODY);
  vi.stubEnv("AIREG_DEV_REMOTE", remote);
  vi.stubEnv("AIREG_DEV_COMPLETE", "1");
  await declareUserRegistry(home.scope);
  await writeConfig({ ...emptyRegistryConfig(), adapters: { dev: ADAPTER } }, 0);

  const { client } = await daemon.start(testClient("flapping_test"));
  await client.request("account.login", { registry: "personal" });
  const before = await client.request("state.snapshot", {});
  await createJob(client, project, before.config.revision);
  const first = await sync(client);
  expect(first.items.get(FLAKY)).toMatchObject({ operation: "pull", outcome: "changed" });
  return { project, remote, client };
});

async function sync(client: RpcClient, retrying?: string): Promise<Ran> {
  const { run } =
    retrying === undefined
      ? await client.request("run.start", { jobId: JOB, mode: "sync" })
      : await client.request("run.retry", { runId: retrying });
  const ended = await finished(client, run.id);
  const { events } = await client.request("run.events", { runId: run.id });
  const items = events.filter((event) => event.eventType === RunEventType.ItemSettled);
  return { run: ended, items: new Map(items.map((event) => [event.artifact ?? "", event])) };
}

function drop(remote: string, name: string): Promise<void> {
  return rm(join(remote, NAMESPACE, "skill", name), { recursive: true });
}

function installed(project: string, name: string): boolean {
  try {
    projected(project, name);
    return true;
  } catch {
    return false;
  }
}

/** Removed, added back at the same bytes, then removed again: the third change undone. */
async function flip({ remote, client }: Environment): Promise<Ran> {
  await drop(remote, FLAKY);
  expect((await sync(client)).items.get(FLAKY)).toMatchObject({ operation: "remove-local" });
  await publishUpstream(remote, FLAKY, BODY);
  expect((await sync(client)).items.get(FLAKY)).toMatchObject({ operation: "pull" });
  await drop(remote, FLAKY);
  await publishUpstream(remote, STEADY, "Name the risk before the fix.");
  return sync(client);
}

describe("an item a job keeps adding and removing", () => {
  test("is held where it is and needs attention, while the job's other items still sync", async ({
    setup,
  }) => {
    const held = await flip(setup);

    expect(held.run.state).toBe("attention");
    expect(held.items.get(FLAKY)).toMatchObject({
      disposition: "pull-delete",
      operation: "attention",
      outcome: "attention",
      errorCode: "flapping",
    });
    expect(held.items.get(STEADY)).toMatchObject({ operation: "pull", outcome: "changed" });
    expect(installed(setup.project, FLAKY)).toBe(true);

    const again = await sync(setup.client);
    expect(again.items.get(FLAKY)).toMatchObject({ outcome: "attention", errorCode: "flapping" });
    expect(installed(setup.project, FLAKY)).toBe(true);
  });

  test("makes the held change when its run is retried", async ({ setup }) => {
    const held = await flip(setup);

    const retried = await sync(setup.client, held.run.id);
    expect(retried.run.state).toBe("succeeded");
    expect(retried.items.get(FLAKY)).toMatchObject({
      operation: "remove-local",
      outcome: "changed",
    });
    expect(installed(setup.project, FLAKY)).toBe(false);
  });

  test("makes the held change once the job is edited", async ({ setup }) => {
    await flip(setup);
    const { config } = await setup.client.request("state.snapshot", {});
    await createJob(setup.client, setup.project, config.revision, 7200);

    const edited = await sync(setup.client);
    expect(edited.items.get(FLAKY)).toMatchObject({
      operation: "remove-local",
      outcome: "changed",
    });
    expect(installed(setup.project, FLAKY)).toBe(false);
  });
});

describe("an item the registry really changed in between", () => {
  test("is not held", async ({ setup }) => {
    const { remote, client } = setup;
    await drop(remote, FLAKY);
    await sync(client);
    await publishUpstream(remote, FLAKY, "Name the risk before the fix.");
    await sync(client);
    await drop(remote, FLAKY);

    const removed = await sync(client);
    expect(removed.run.state).toBe("succeeded");
    expect(removed.items.get(FLAKY)).toMatchObject({
      operation: "remove-local",
      outcome: "changed",
    });
  });
});
