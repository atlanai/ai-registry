import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { gitRegistry, registry } from "#test/kit/builders/registry.ts";
import { type Aireg, test as base } from "#test/kit/fixtures.ts";

const test = base.extend("repo", ({ git, tmp }) => gitRegistry(git, join(tmp, "kit")));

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
