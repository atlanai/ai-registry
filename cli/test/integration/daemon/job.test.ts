import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";
import { registerBuiltinAdapters } from "#adapters/index.ts";
import { emptyRegistryConfig, type Job } from "#core/config/model.ts";
import { writeConfig } from "#core/config/repository.ts";
import type { RunRecord } from "#core/run/model.ts";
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
  terminal,
  testClient,
  wait,
} from "#test/kit/daemon.ts";
import { test } from "#test/kit/fixtures.ts";
import { projected } from "#test/kit/target.ts";

const CLIENT = testClient("watch_test");

describe("job methods", () => {
  test("creates a job, syncs it, and reports drift without applying it", async ({
    tmp,
    home,
    project,
    daemon,
  }) => {
    const remote = join(tmp, "remote");
    await publishUpstream(remote, "quality-check", "Read the diff.");
    await declareUserRegistry(home.scope);
    vi.stubEnv("AIREG_DEV_REMOTE", remote);
    await writeConfig({ ...emptyRegistryConfig(), adapters: { dev: ADAPTER } }, 0);

    const { client } = await daemon.start(CLIENT);
    await client.request("account.login", { registry: "personal" });
    const before = await client.request("state.snapshot", {});
    const created = await client.request("job.create", {
      expectedRevision: before.config.revision,
      root: project,
      scope: "project",
      registry: "personal",
      address: ENDPOINT,
      adapter: "dev",
      config: { namespace: NAMESPACE },
      name: "watch_dev",
      intervalSeconds: 3600,
    });
    expect((created.job as Job).steps.map((step) => step.kind)).toEqual([
      "pull",
      "publish",
      "prune",
    ]);
    const manifest = await readFile(join(project, ".registry", "manifest.yml"), "utf8");
    expect(manifest).toContain(`namespace: ${NAMESPACE}`);
    expect(manifest).toContain("- personal");

    // Not left to the scheduler's next tick: a run it already started is joined.
    const started = await client.request("run.start", {
      jobId: "watch_dev",
      mode: "sync",
    });
    expect((await finished(client, started.run.id)).state).toBe("succeeded");

    const synced = await jobStatus("watch_dev");
    expect(synced.artifacts).toEqual([
      expect.objectContaining({
        name: "quality-check",
        kind: "skill",
        disposition: "synced",
        operation: "none",
      }),
    ]);

    await publishUpstream(remote, "quality-check", "Read the diff, then name the risk.");
    const drifted = await jobStatus("watch_dev");
    expect(drifted.artifacts).toEqual([
      expect.objectContaining({ name: "quality-check", disposition: "pull", operation: "pull" }),
    ]);
    // Reporting drift downloads bytes but must not place them.
    const staged = projected(project, "quality-check");
    expect(await readFile(staged, "utf8")).not.toContain("name the risk");
  });

  test("pauses sync and answers a second pause against the same revision as stale", async ({
    daemon,
  }) => {
    await writeConfig(emptyRegistryConfig(), 0);

    const { client } = await daemon.start(CLIENT);
    const { config } = await client.request("state.snapshot", {});
    const paused = await client.request("settings.patch", {
      expectedRevision: config.revision,
      paused: true,
    });
    expect(paused.config.paused).toBe(true);
    const stale = await client
      .request("settings.patch", { expectedRevision: config.revision, paused: false })
      .catch((error: unknown) => error);
    expect(stale).toMatchObject({
      code: RpcErrorCode.StaleRevision,
      data: { revision: paused.config.revision },
    });
  }, 30_000);
});

describe("job.create without login", () => {
  test("adopts a public registry and still writes the job", async ({ tmp, home, daemon }) => {
    const kit = join(tmp, "kit");
    await mkdir(join(kit, "skills", "hello"), { recursive: true });
    await writeFile(join(kit, "skills", "hello", "SKILL.md"), "---\nname: hello\n---\n");
    const userScope = home.scope;
    await mkdir(userScope, { recursive: true });
    await writeFile(
      join(userScope, "manifest.yml"),
      ["registries:", "  kit:", `    source: ${kit}`, "    adapter: local", ""].join("\n"),
    );
    registerBuiltinAdapters();
    await writeConfig(emptyRegistryConfig(), 0);

    const { client } = await daemon.start(testClient("job_adopt"));
    const before = await client.request("state.snapshot", {});
    expect(before.config.accounts).toEqual([]);
    const created = await client.request("job.create", {
      expectedRevision: before.config.revision,
      root: userScope,
      scope: "user",
      registry: "kit",
    });
    expect(created.job.id).toBe("job_skills_kit");
    expect(created.config.accounts).toHaveLength(1);
    expect(created.config.jobs).toHaveLength(1);
  }, 30_000);

  test("refuses a registry whose adapter requires an account", async ({ project, daemon }) => {
    await mkdir(join(project, ".registry"), { recursive: true });
    await writeFile(
      join(project, ".registry", "manifest.yml"),
      [
        "registries:",
        "  personal:",
        `    source: ${ENDPOINT}`,
        "    adapter: dev",
        "    config:",
        `      namespace: ${NAMESPACE}`,
        "",
      ].join("\n"),
    );
    await writeConfig({ ...emptyRegistryConfig(), adapters: { dev: ADAPTER } }, 0);

    const { client } = await daemon.start(testClient("job_auth"));
    const before = await client.request("state.snapshot", {});
    const failed = await client
      .request("job.create", {
        expectedRevision: before.config.revision,
        root: project,
        scope: "project",
        registry: "personal",
        config: { namespace: NAMESPACE },
      })
      .catch((error: unknown) => error);
    expect(failed).toMatchObject({
      code: RpcErrorCode.InvalidParams,
      message: "personal needs a signed-in account for a job to run as.",
      data: {
        code: "unauthorized",
        hint: "Run `aireg auth login personal`. A job never sees AIREG_TOKEN_PERSONAL, since the daemon does not inherit it.",
      },
    });
  });
});

async function scheduled(client: RpcClient, jobId: string): Promise<RunRecord> {
  return wait("Scheduled run", async () => {
    const { runs } = await client.request("run.list", { jobId });
    return runs.length > 0 && runs.every(terminal) ? runs[0] : undefined;
  });
}

describe("adapter jobs", () => {
  test("runs an adapter's step on the schedule, in the ordinary run mode", async ({
    tmp,
    home,
    daemon,
  }) => {
    vi.stubEnv("AIREG_DEV_REMOTE", join(tmp, "remote"));
    await declareUserRegistry(home.scope);
    await writeConfig({ ...emptyRegistryConfig(), adapters: { dev: ADAPTER } }, 0);

    const { client } = await daemon.start(testClient("adapter_job_test"));
    const { account } = await client.request("account.login", { registry: "personal" });
    const before = await client.request("state.snapshot", {});
    const created = await client.request("job.create", {
      type: "probe",
      expectedRevision: before.config.revision,
      account: account.id,
      name: "watch_probe",
      intervalSeconds: 3600,
    });
    expect(created.job.steps.map((step: { kind: string }) => step.kind)).toEqual(["probe"]);

    const run = await scheduled(client, "watch_probe");
    expect(run.mode).toBe("sync");
    expect(run.state).toBe("succeeded");

    // An adapter's step takes the run's mode, never the kind's.
    const manual = await client.request("run.start", {
      jobId: "watch_probe",
      mode: "sync",
    });
    const settled = await wait("Manual run", async () => {
      const { run: latest } = await client.request("run.get", { runId: manual.run.id });
      return terminal(latest) ? latest : undefined;
    });
    expect(settled.state).toBe("succeeded");
  });
});
