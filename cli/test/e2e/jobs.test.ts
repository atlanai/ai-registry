import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { RunEventType } from "#core/run/model.ts";
import { runDatabasePath, SqliteRunStore } from "#daemon/runs/store.ts";
import { gitRegistry, registry } from "#test/kit/builders/registry.ts";
import { type Aireg, test as base } from "#test/kit/fixtures.ts";

const test = base.extend("repo", ({ git, tmp }) => gitRegistry(git, join(tmp, "kit")));

describe("stopping the daemon", () => {
  // The stand-in git is a shell script, which Windows does not run.
  test.skipIf(process.platform === "win32")(
    "stops a run that waits on git, and exits 0",
    async ({ aireg, project, tmp, repo }) => {
      const bin = join(tmp, "hung-git");
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, "git"), "#!/bin/sh\nexec sleep 30\n");
      await chmod(join(bin, "git"), 0o755);
      await aireg(["init", "--for", "claude-code"]);
      const added = await aireg(["add", `file://${repo}`, "--as", "kit"]);
      expect(added.code, added.stderr).toBe(0);

      // The daemon this starts inherits the git that never answers.
      const hung = { env: { PATH: `${bin}:${process.env.PATH ?? ""}` } };
      expect((await aireg(["job", "add", "--registry", "kit"], hung)).code).toBe(0);
      const state = async () => {
        const runs = JSON.parse((await aireg(["job", "runs", "--json"])).stdout) as {
          data: { runs: { state: string }[] };
        };
        return runs.data.runs[0]?.state;
      };
      await expect.poll(state, { interval: 100, timeout: 10_000 }).toBe("running");

      const stopped = await aireg(["daemon", "stop"], { cwd: project });
      expect(stopped.code, stopped.stderr).toBe(0);
    },
  );
});

describe("background sync jobs", () => {
  test("adds a job per folder, the user scope included", async ({ aireg, home, tmp, repo }) => {
    const folders = [join(tmp, "jobs", "a"), join(tmp, "jobs", "b")];
    for (const cwd of folders) {
      await mkdir(cwd, { recursive: true });
      await aireg(["init", "--for", "claude-code"], { cwd });
      // Declared, not installed: a job is added for the registry, whatever it installs.
      const declared = await aireg(["registry", "add", `file://${repo}`, "--as", "kit"], { cwd });
      expect(declared.code, declared.stderr).toBe(0);
      const job = await aireg(["job", "add", "--registry", "kit"], { cwd });
      expect(job.code, job.stderr).toBe(0);
    }
    const user = await aireg(["add", `file://${repo}`, "--as", "kit", "-g"], { cwd: tmp });
    expect(user.code, user.stderr).toBe(0);
    expect(user.stdout).toContain("up to date every 15 minutes");

    const listed = JSON.parse((await aireg(["job", "list", "--json"], { cwd: tmp })).stdout) as {
      data: { jobs: { id: string; steps: { root?: string }[] }[] };
    };
    const synced = listed.data.jobs.map((job) => [job.id, job.steps[0]?.root]);
    expect(synced).toEqual([
      ["job_skills_kit", await realpath(folders[0] as string)],
      ["job_skills_kit-b", await realpath(folders[1] as string)],
      ["job_skills_kit-user", await realpath(home.scope)],
    ]);

    // Read by a person, so the user scope is a home path, as every other command prints it.
    const text = await aireg(["job", "list"], { cwd: tmp });
    expect(text.stdout).toMatch(/job_skills_kit-user\s+kit\s+~\/\.registry\s/);

    // `job runs` starts a stopped daemon, as every other job command does.
    expect((await aireg(["daemon", "stop"], { cwd: tmp })).code).toBe(0);
    const runs = await aireg(["job", "runs", "--json"], { cwd: tmp });
    expect(runs.code, runs.stderr).toBe(0);
    expect(JSON.parse(runs.stdout)).toMatchObject({ ok: true });
  }, 120_000);
});

describe("removing a registry", () => {
  const jobIds = async (aireg: Aireg, cwd: string) =>
    (
      JSON.parse((await aireg(["job", "list", "--json"], { cwd })).stdout) as {
        data: { jobs: { id: string }[] };
      }
    ).data.jobs.map((job) => job.id);

  test("takes the jobs that sync from it into that scope, and no other", async ({
    aireg,
    tmp,
    repo,
  }) => {
    const project = join(tmp, "app");
    await mkdir(project, { recursive: true });
    const user = await aireg(["add", `file://${repo}`, "--as", "kit", "-g"], { cwd: tmp });
    expect(user.code, user.stderr).toBe(0);
    await aireg(["init", "--for", "claude-code"], { cwd: project });
    const declared = await aireg(["registry", "add", `file://${repo}`, "--as", "kit"], {
      cwd: project,
    });
    expect(declared.code, declared.stderr).toBe(0);
    expect((await aireg(["job", "add", "--registry", "kit"], { cwd: project })).code).toBe(0);
    const projectJob = (await jobIds(aireg, tmp)).find((id) => id !== "job_skills_kit");

    const planned = await aireg(["registry", "remove", "kit", "--dry-run"], { cwd: project });
    expect(planned.stdout).toContain(
      `Would remove registry kit and its background job ${projectJob}.`,
    );
    expect(await jobIds(aireg, tmp)).toHaveLength(2);

    const removed = await aireg(["registry", "remove", "kit", "--json"], { cwd: project });
    expect(removed.code, removed.stderr).toBe(0);
    expect(JSON.parse(removed.stdout).data.jobs).toEqual([projectJob]);
    expect(await jobIds(aireg, tmp)).toEqual(["job_skills_kit"]);

    // Counted by what is installed: the one `kit` entry installs two artifacts.
    const needed = await aireg(["registry", "remove", "kit", "-g"], { cwd: tmp });
    expect(needed.code).toBe(1);
    expect(needed.stderr).toContain("Registry kit still provides 2 installed artifacts.");

    expect((await aireg(["remove", "--all", "-g", "-y"], { cwd: tmp })).code).toBe(0);
    const gone = await aireg(["registry", "remove", "kit", "-g"], { cwd: tmp });
    expect(gone.code, gone.stderr).toBe(0);
    expect(gone.stdout).toContain("Removed registry kit and its background job job_skills_kit.");
    expect(await jobIds(aireg, tmp)).toEqual([]);
  }, 120_000);

  test("keeps a registry a watch job publishes to", async ({ aireg, home, tmp }) => {
    const reg = join(tmp, "reg");
    await registry(reg, { name: "demo", slug: "demo" }).skill("personal/hello@0.1.0").write();
    const mine = join(home.dir, "mine", "skills");
    await mkdir(join(mine, "notes"), { recursive: true });
    await writeFile(join(mine, "notes", "SKILL.md"), "---\nname: notes\ndescription: N.\n---\n");
    expect((await aireg(["registry", "add", reg, "-g"])).code).toBe(0);
    const watch = await aireg(["job", "add", "-g", "--watch", mine, "--to", "demo/personal"]);
    expect(watch.code, watch.stderr).toBe(0);

    const refused = await aireg(["registry", "remove", "demo", "-g"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "Job job_skills_demo uses registry demo to publish your folders.",
    );
    // Written as the person reads it, and runnable as printed.
    expect(refused.stderr).toContain("aireg watch remove ~/mine/skills -g");
    expect(await jobIds(aireg, tmp)).toEqual(["job_skills_demo"]);
    expect(await readFile(join(home.scope, "manifest.yml"), "utf8")).toContain("demo:");
  });
});

describe("a job that also declares artifacts with -s", () => {
  test("declares each by its full address, once, and refuses a name the registry lacks", async ({
    aireg,
    tmp,
  }) => {
    const work = join(tmp, "work");
    const project = join(work, "app");
    await registry(join(work, "reg"), { name: "acme", slug: "acme" })
      .skill("eng/pr-review@1.0.0")
      .skill("eng/lint@1.0.0")
      .write();
    await mkdir(project, { recursive: true });
    const manifest = join(project, ".registry", "manifest.yml");
    await aireg(["init", "--for", "claude-code"], { cwd: project });
    expect(
      (await aireg(["add", "../reg", "--as", "acme", "-s", "lint"], { cwd: project })).code,
    ).toBe(0);

    const job = await aireg(["job", "add", "--registry", "acme", "-s", "pr-review"], {
      cwd: project,
    });
    expect(job.code, job.stderr).toBe(0);
    const declared = await readFile(manifest, "utf8");
    expect(declared).toContain(
      "artifacts:\n  - acme/eng/skill/lint\n  - acme/eng/skill/pr-review\n",
    );

    const again = ["job", "add", "--registry", "acme", "-s", "eng/pr-review", "-s", "lint"];
    expect((await aireg(again, { cwd: project })).code).toBe(0);
    expect(await readFile(manifest, "utf8")).toBe(declared);

    const missing = await aireg(["job", "add", "--registry", "acme", "-s", "nope"], {
      cwd: project,
    });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('acme publishes nothing named "nope".');
    expect(await readFile(manifest, "utf8")).toBe(declared);

    const listed = await aireg(["list"], { cwd: project });
    expect(listed.code, listed.stderr).toBe(0);
  });
});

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
    repo: string,
    runs: readonly PastRun[],
    before: (jobId: string) => string[][] = () => [],
  ): Promise<{ jobId: string; ids: string[]; newest: string }> {
    await aireg(["init", "--for", "claude-code"]);
    expect((await aireg(["registry", "add", `file://${repo}`, "--as", "kit"])).code).toBe(0);
    expect((await aireg(["job", "add", "--registry", "kit"])).code).toBe(0);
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
