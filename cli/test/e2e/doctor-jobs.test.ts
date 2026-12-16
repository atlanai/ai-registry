import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { RunEventType } from "#core/run/model.ts";
import { runDatabasePath, SqliteRunStore } from "#daemon/runs/store.ts";
import { gitRegistry } from "#test/kit/builders/registry.ts";
import { type Aireg, test as base } from "#test/kit/fixtures.ts";

const test = base.extend("repo", ({ git, tmp }) => gitRegistry(git, join(tmp, "kit")));

describe("doctor on background jobs", () => {
  interface Doctor {
    checks: { name: string; ok: boolean; detail: string; fix?: string }[];
    jobs: { id: string; problem?: string; failing: number; fix?: string }[];
  }

  interface PastRun {
    state?: "succeeded" | "attention" | "failed" | "canceled";
    errorCode?: string;
    changed?: number;
    lockDigest?: string;
    trigger?: "schedule" | "watch";
    /** Started and not finished yet. */
    running?: boolean;
  }

  /** A job whose daemon is stopped, with `runs` finished after any it ran itself, newest last. */
  async function jobWithRuns(
    aireg: Aireg,
    repo: string | { add: string[]; signIn: string[] },
    runs: readonly PastRun[],
    before: (jobId: string) => string[][] = () => [],
  ): Promise<{ jobId: string; ids: string[]; newest: string }> {
    await aireg(["init", "--for", "claude-code"]);
    const { add, signIn } =
      typeof repo === "string" ? { add: [`file://${repo}`], signIn: [] } : repo;
    const added = await aireg(["registry", "add", ...add, "--as", "kit"]);
    expect(added.code, added.stderr).toBe(0);
    for (const token of signIn) {
      const login = await aireg(["auth", "login", "kit", "--token-stdin", "--yes"], {
        input: `${token}\n`,
      });
      expect(login.code, login.stderr).toBe(0);
    }
    const job = await aireg(["job", "add", "--registry", "kit"]);
    expect(job.code, job.stderr).toBe(0);
    const listed = (await aireg(["job", "list", "--json"])).json<{ jobs: { id: string }[] }>();
    const jobId = listed.data?.jobs[0]?.id as string;
    for (const args of before(jobId)) {
      const ran = await aireg(args);
      expect(ran.code, ran.stderr).toBe(0);
    }
    expect((await aireg(["daemon", "stop"])).code).toBe(0);

    const store = await SqliteRunStore.open(runDatabasePath());
    const ids: string[] = [];
    let newest = "";
    try {
      // After any run the daemon started before it stopped, so the seeded runs are the newest.
      const start = Date.now();
      runs.forEach((past, index) => {
        const at = start + index * 10;
        newest = `run_${randomUUID()}`;
        ids.push(newest);
        store.create({
          id: newest,
          jobId,
          accountId: "kit",
          configRevision: 1,
          mode: "sync",
          trigger: past.trigger ?? "schedule",
          requestedAtMs: at,
          deadlineAtMs: at + 1_000,
        });
        store.start(newest, "pull", at);
        for (let item = 0; item < (past.changed ?? 0); item += 1) {
          store.progress(newest, "pull", {
            occurredAtMs: at,
            eventType: RunEventType.ItemSettled,
            artifact: `acme/skill-${item}`,
            outcome: "changed",
          });
        }
        if (past.running === true) return;
        const { errorCode, lockDigest } = past;
        store.finish(newest, {
          state: past.state ?? (errorCode === undefined ? "succeeded" : "failed"),
          finishedAtMs: at + 5,
          ...(errorCode === undefined ? {} : { errorCode }),
          ...(lockDigest === undefined ? {} : { lockDigest }),
        });
      });
    } finally {
      store.close();
    }
    return { jobId, ids, newest };
  }

  async function doctor(aireg: Aireg): Promise<Doctor> {
    const ran = await aireg(["doctor", "--json"]);
    expect(ran.code, ran.stderr).toBe(0);
    return ran.json<Doctor>().data as Doctor;
  }

  const check = (found: Doctor, name: string) => found.checks.find((c) => c.name === name);

  test("names a stopped daemon and a failing job, with what to run", async ({ aireg, repo }) => {
    const failed = { errorCode: "adapter_unavailable" };
    const { jobId, newest } = await jobWithRuns(aireg, repo, [failed, failed, failed]);

    const found = await doctor(aireg);
    expect(check(found, "daemon")).toMatchObject({ ok: false, fix: "aireg daemon start" });
    expect(check(found, "jobs")).toMatchObject({
      ok: false,
      fix: `aireg job runs ${newest} && aireg logs --daemon --grep ${newest}`,
    });
    expect(found.jobs).toContainEqual(
      expect.objectContaining({ id: jobId, problem: "failing", failing: 3 }),
    );
    const status = await aireg(["daemon", "status", "--json"]);
    expect(status.json<{ status: string }>().data?.status).toBe("down");
  }, 120_000);

  test("points a refused job at its runs when aireg keeps no sign-in for the registry", async ({
    aireg,
    repo,
  }) => {
    const { newest } = await jobWithRuns(aireg, repo, [{ errorCode: "adapter_unauthorized" }]);

    const found = await doctor(aireg);
    expect(check(found, "jobs")).toMatchObject({
      ok: false,
      fix: `aireg job runs ${newest} && aireg logs --daemon --grep ${newest}`,
    });
  }, 120_000);

  test("signs a refused job in again when its adapter keeps a sign-in", async ({ aireg, home }) => {
    // Owner-only, as aireg makes it: under a 002 umask a plain mkdir is group-writable.
    await mkdir(home.aireg, { recursive: true, mode: 0o700 });
    const adapter = join(home.dir, "signs-in.mjs");
    await writeFile(
      adapter,
      `export default {
  id: "signs-in", displayName: "Signs in", protocol: 1, artifactKinds: ["skill"],
  dispatch: { hosts: ["registry.acme.example"] },
  capabilities: { pinsSource: false, auth: true },
  auth: { login: async ({ token }) => ({ credential: { type: "bearer", accessToken: token } }) },
  connect: async () => ({
    resolve: async () => ({ artifacts: [] }),
    fetch: async () => new Uint8Array(),
    close: async () => {},
  }),
};
`,
    );
    await writeFile(
      join(home.aireg, "config.yml"),
      `schemaVersion: 1\nrevision: 0\nadapters:\n  signs-in: ${adapter}\naccounts: []\njobs: []\n`,
    );
    const { jobId } = await jobWithRuns(
      aireg,
      {
        add: ["https://registry.acme.example/team", "--adapter", "signs-in"],
        signIn: ["synthetic"],
      },
      [{ errorCode: "adapter_unauthorized" }],
    );

    const found = await doctor(aireg);
    expect(check(found, "jobs")).toMatchObject({
      ok: false,
      fix: `aireg auth login kit && aireg job start ${jobId}`,
    });
  }, 120_000);

  test("reports run history from another version and leaves it as it is", async ({
    aireg,
    repo,
  }) => {
    await jobWithRuns(aireg, repo, [{}, {}]);
    const { DatabaseSync } = await import("node:sqlite");
    const other = new DatabaseSync(runDatabasePath());
    other.exec("PRAGMA user_version = 999;");
    const before = other.prepare("SELECT count(*) AS runs FROM runs").get();
    other.close();

    const found = await doctor(aireg);
    expect(check(found, "jobs")).toMatchObject({ ok: false });
    expect(check(found, "jobs")?.detail).toContain("run history cannot be read");
    const after = new DatabaseSync(runDatabasePath(), { readOnly: true });
    try {
      expect(after.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 999 });
      expect(after.prepare("SELECT count(*) AS runs FROM runs").get()).toEqual(before);
    } finally {
      after.close();
    }
  }, 120_000);

  test("names a pause instead of the problems of jobs that do not run", async ({ aireg, repo }) => {
    const failed = { errorCode: "adapter_unavailable" };
    const { jobId } = await jobWithRuns(aireg, repo, [failed, failed], () => [["job", "pause"]]);

    const found = await doctor(aireg);
    expect(check(found, "jobs")).toMatchObject({ ok: true, fix: "aireg job resume" });
    const job = found.jobs.find((each) => each.id === jobId);
    expect(job).toMatchObject({ failing: 2 });
    expect(job?.problem).toBeUndefined();
  }, 120_000);

  test("flags a job whose runs keep putting its lock back, after a canceled run and mid-run", async ({
    aireg,
    repo,
  }) => {
    const { jobId, ids } = await jobWithRuns(aireg, repo, [
      { changed: 1, lockDigest: "a" },
      { changed: 1, lockDigest: "b" },
      { changed: 1, lockDigest: "a" },
      { state: "canceled" },
      { running: true },
    ]);

    const found = await doctor(aireg);
    expect(check(found, "jobs")).toMatchObject({ ok: false, fix: `aireg job runs ${ids[2]}` });
    expect(found.jobs).toContainEqual(expect.objectContaining({ id: jobId, problem: "cycling" }));
  }, 120_000);

  test("suggests a look at a run that ended needing attention", async ({ aireg, repo }) => {
    const { jobId, newest } = await jobWithRuns(aireg, repo, [{ state: "attention" }]);

    const found = await doctor(aireg);
    expect(check(found, "jobs")).toMatchObject({ ok: true, fix: `aireg job runs ${newest}` });
    expect(found.jobs).toContainEqual(expect.objectContaining({ id: jobId, problem: "attention" }));
  }, 120_000);

  test("suggests a look at a job its folder's edits keep starting", async ({ aireg, repo }) => {
    const { jobId } = await jobWithRuns(aireg, repo, Array(13).fill({ trigger: "watch" }));

    const found = await doctor(aireg);
    expect(check(found, "jobs")).toMatchObject({ ok: true, fix: `aireg job runs --job ${jobId}` });
    expect(found.jobs).toContainEqual(expect.objectContaining({ id: jobId, problem: "busy" }));
  }, 120_000);

  test("names a disabled job and how to switch it back on", async ({ aireg, repo }) => {
    const { jobId } = await jobWithRuns(
      aireg,
      repo,
      [{ errorCode: "adapter_unavailable" }],
      (id) => [["job", "disable", id]],
    );

    const found = await doctor(aireg);
    expect(check(found, "jobs")).toMatchObject({ ok: true, fix: `aireg job enable ${jobId}` });
    expect(check(found, "jobs")?.detail).toContain("1 disabled");
  }, 120_000);
});
