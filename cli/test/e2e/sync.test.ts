import { spawn } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { leaseKey } from "#core/lease/location.ts";
import { registry } from "#test/kit/builders/registry.ts";
import { test } from "#test/kit/fixtures.ts";
import { BIN } from "#test/kit/run.ts";
import { lockPath, writeManifestIn } from "#test/kit/scope.ts";
import { skillBody } from "#test/kit/spec-root.ts";

describe("a sync that publishes a batch", () => {
  test("fails a skill with no place in the registry alone, and publishes the rest", async ({
    aireg,
    git,
    tmp,
    project,
  }) => {
    const team = join(tmp, "team");
    await registry(team, { name: "team", slug: "team" })
      .skill("eng/tool@0.1.0", { body: "Version one.\n" })
      .write();
    await git.init(project);
    expect((await aireg(["registry", "add", team, "--as", "team"])).code).toBe(0);
    expect((await aireg(["add", "team/eng/tool", "-y"])).code).toBe(0);
    await appendFile(join(project, ".claude", "skills", "tool", "SKILL.md"), "Edited here.\n");
    // New local work, and the account names no namespace to publish it into.
    await mkdir(join(project, ".claude", "skills", "mine"), { recursive: true });
    await writeFile(join(project, ".claude", "skills", "mine", "SKILL.md"), skillBody("mine"));

    const sent = await aireg(["sync", "--publish", "on", "-y"]);
    const output = `${sent.stdout}${sent.stderr}`;
    expect(sent.code, output).toBe(1);
    expect(output).toMatch(/published\s+tool\n/);
    expect(output).toMatch(
      /failed\s+mine\s+mine has no namespace or version, so there is no path in the registry/,
    );
    expect(output).not.toMatch(/failed\s+tool/);
    expect(output).toContain("Checked 2 artifacts: 1 changed and 1 failed.");
    const versions = await readFile(
      join(team, "artifacts", "eng", "skill", "tool", "versions.json"),
      "utf8",
    );
    expect(versions).toContain('"0.1.1"');
  });
});

describe("a sync whose run is canceled before it finishes", () => {
  test("fails, naming why, instead of reporting the scope in sync", async ({
    aireg,
    home,
    project,
    tmp,
  }) => {
    const market = join(tmp, "market");
    await registry(market).skill("acme/lint@1.0.0").write();
    await writeManifestIn(
      project,
      `targets:\n  - claude\nregistries:\n  kit: ${JSON.stringify(market)}\nartifacts:\n  - kit/acme/skill/lint\n`,
    );
    expect((await aireg(["install"])).code).toBe(0);
    await registry(market).skill("acme/lint@1.0.0").skill("acme/lint@1.1.0").write();
    // Held from another host, so the run waits on it rather than taking it over.
    const lease = join(
      project,
      ".registry",
      "leases",
      `${leaseKey({ lock: lockPath(project) })}.lease`,
    );
    await mkdir(lease, { recursive: true });
    await writeFile(
      join(lease, "meta.json"),
      JSON.stringify({
        id: "held",
        scope: "project",
        lock: "",
        host: "",
        pid: 4242,
        acquiredAtMs: 0,
      }),
    );

    const child = spawn(process.execPath, [BIN, "sync"], {
      cwd: project,
      env: { ...process.env, ...home.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));

    const running = async () => {
      const listed = (await aireg(["job", "runs", "--json"])).json<{
        runs: { id: string; state: string }[];
      }>();
      return listed.data?.runs.find((run) => run.state === "running")?.id;
    };
    await expect.poll(running, { interval: 200, timeout: 20_000 }).toBeDefined();
    expect((await aireg(["job", "cancel", (await running()) as string])).code).toBe(0);

    expect(await exited).toBe(1);
    expect(stdout).not.toContain("In sync");
    expect(stderr).toContain("Could not finish syncing kit: canceled.");
  });
});
