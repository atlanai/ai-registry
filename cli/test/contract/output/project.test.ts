import { appendFile, cp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect } from "vitest";
import { leaseKey } from "#core/lease/location.ts";
import { registry } from "#test/kit/builders/registry.ts";
import { test } from "#test/kit/fixtures.ts";
import { lockPath, writeManifestIn } from "#test/kit/scope.ts";
import { skillBody } from "#test/kit/spec-root.ts";
import { outputContract } from "./kit.ts";

describe("init --json", () => {
  const contract = outputContract("init");

  test("init prints data its schema describes, with and without a registry", async ({
    aireg,
    tmp,
  }) => {
    await registry(join(tmp, "acme-registry"), { name: "acme", slug: "acme" })
      .skill("engineering/lint@1.0.0", { description: "Runs the linters." })
      .write();
    expect(await contract.violations(aireg, ["init", "--for", "claude-code"], "init")).toBe("");

    const app = join(tmp, "app");
    await mkdir(app);
    const setUp = ["init", "--registry", "../acme-registry"];
    expect(await contract.violations((args) => aireg(args, { cwd: app }), setUp, "init")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("add --json", () => {
  const contract = outputContract("add");

  test("add prints data its schema describes", async ({ aireg, tmp }) => {
    const kit = await registry(join(tmp, "kit")).skill("kit/lint@1.0.0").write();
    // A folder of skills is not a registry, so its add names the layout.
    const folder = join(tmp, "skills");
    await mkdir(join(folder, "pdf"), { recursive: true });
    await writeFile(
      join(folder, "pdf", "SKILL.md"),
      "---\nname: pdf\ndescription: Read PDFs.\n---\n",
    );
    expect((await aireg(["init", "--for", "claude-code"])).code).toBe(0);

    expect(await contract.violations(aireg, ["add", kit, "--all", "--dry-run"], "add")).toBe("");
    expect(await contract.violations(aireg, ["add", kit, "--all"], "add")).toBe("");
    expect(await contract.violations(aireg, ["add", folder, "--all"], "add")).toBe("");
    // Into the user scope, so a background job keeps it current.
    expect(
      await contract.violations(aireg, ["add", "-g", kit, "--all", "--for", "claude-code"], "add"),
    ).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("install --json", () => {
  const contract = outputContract("install");

  test("install prints data its schema describes", async ({ aireg, tmp }) => {
    const kit = await registry(join(tmp, "kit")).skill("kit/lint@1.0.0").write();
    expect((await aireg(["init", "--for", "claude-code"])).code).toBe(0);
    expect((await aireg(["add", kit, "--all"])).code).toBe(0);

    expect(await contract.violations(aireg, ["install", "--dry-run"], "install")).toBe("");
    expect(await contract.violations(aireg, ["install"], "install")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("list --json", () => {
  const contract = outputContract("list");

  test("list prints data its schema describes, for all and for one", async ({
    aireg,
    project,
    tmp,
  }) => {
    const market = join(tmp, "market");
    await registry(market, { name: "acme", slug: "acme" })
      .skill("eng/lint@1.0.0")
      .agent("eng/reviewer@1.0.0", { dependsOn: ["eng/skill/lint@1.0.0"] })
      .write();
    await writeManifestIn(
      project,
      `targets:\n  - claude\n  - codex\nregistries:\n  acme: ${JSON.stringify(market)}\nartifacts: []\n`,
    );
    const added = await aireg(["add", "acme/eng/agent/reviewer", "-y"]);
    expect(added.code, added.stderr).toBe(0);

    expect(await contract.violations(aireg, ["list"], "list")).toBe("");
    // `lint` is installed only for `reviewer`, so both forms carry `neededBy`.
    expect(await contract.violations(aireg, ["list", "lint"], "list")).toBe("");
    expect(await contract.violations(aireg, ["list", "reviewer"], "list")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("outdated --json", () => {
  const contract = outputContract("outdated");

  test("outdated prints data its schema describes", async ({ aireg, project, tmp }) => {
    const market = join(tmp, "market");
    await registry(market, { name: "acme", slug: "acme" })
      .skill("eng/lint@1.0.0")
      .skill("eng/lint@1.1.0")
      .skill("eng/fmt@1.0.0")
      .write();
    await writeManifestIn(
      project,
      `targets:\n  - claude\nregistries:\n  acme: ${JSON.stringify(market)}\nartifacts: []\n`,
    );
    for (const address of ["acme/eng/skill/lint@1.0.0", "acme/eng/skill/fmt"]) {
      const added = await aireg(["add", address, "-y"]);
      expect(added.code, added.stderr).toBe(0);
    }

    // A pin holding back a newer version is not something to act on, so this exits 0.
    expect(await contract.violations(aireg, ["outdated"], "outdated")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("update --json", () => {
  const contract = outputContract("update");

  test("update prints data its schema describes", async ({ aireg, tmp }) => {
    const kit = registry(join(tmp, "kit")).skill("kit/lint@1.0.0");
    const at = await kit.write();
    expect((await aireg(["init", "--for", "claude-code"])).code).toBe(0);
    expect((await aireg(["add", at, "--all"])).code).toBe(0);
    await kit.skill("kit/lint@1.1.0").write();

    expect(await contract.violations(aireg, ["update", "--dry-run"], "update")).toBe("");
    expect(await contract.violations(aireg, ["update"], "update")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("remove --json", () => {
  const contract = outputContract("remove");

  test("remove prints data its schema describes", async ({ aireg, tmp }) => {
    const kit = await registry(join(tmp, "kit")).skill("kit/lint@1.0.0").write();
    expect((await aireg(["init", "--for", "claude-code"])).code).toBe(0);
    expect((await aireg(["add", kit, "--all"])).code).toBe(0);

    expect(await contract.violations(aireg, ["remove", "lint", "--dry-run"], "remove")).toBe("");
    expect(await contract.violations(aireg, ["remove", "lint"], "remove")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("status --json", () => {
  const contract = outputContract("status");

  test("status prints data its schema describes", async ({ aireg, project, tmp }) => {
    const market = join(tmp, "market");
    await registry(market, { name: "acme", slug: "acme" })
      .skill("eng/lint@1.0.0")
      .agent("eng/reviewer@1.0.0", { dependsOn: ["eng/skill/lint@1.0.0"] })
      .write();
    // Gemini CLI loads a project's skills only once trusted, which fills `needsApproval`.
    await writeManifestIn(
      project,
      `targets:\n  - claude\n  - gemini\nregistries:\n  acme: ${JSON.stringify(market)}\nartifacts: []\n`,
    );
    const added = await aireg(["add", "acme/eng/agent/reviewer", "-y"]);
    expect(added.code, added.stderr).toBe(0);
    // Reported without changing the exit status, which stays 0 while every artifact is ok.
    const mine = join(project, ".claude", "skills", "mine");
    await mkdir(mine, { recursive: true });
    await writeFile(join(mine, "SKILL.md"), "---\nname: mine\ndescription: Mine.\n---\n");
    await symlink(join(tmp, "gone"), join(project, ".claude", "skills", "ghost"));
    // Fills `duplicates`: a copy of an installed skill, a renamed copy, and another `mine`.
    await cp(
      join(project, ".claude", "skills", "lint"),
      join(project, ".claude", "skills", "lint-copy"),
      {
        recursive: true,
        dereference: true,
      },
    );
    await mkdir(join(project, ".claude", "skills", "also-mine"));
    await writeFile(
      join(project, ".claude", "skills", "also-mine", "SKILL.md"),
      "---\nname: also-mine\ndescription: Mine.\n---\n",
    );
    await mkdir(join(project, ".gemini", "skills", "mine"), { recursive: true });
    await writeFile(
      join(project, ".gemini", "skills", "mine", "SKILL.md"),
      "---\nname: mine\ndescription: Not mine.\n---\n",
    );
    const { data } = JSON.parse((await aireg(["status", "--json"])).stdout);
    expect(
      data.duplicates.map((group: { match: string; artifacts: { registry?: string }[] }) => [
        group.match,
        group.artifacts.some((copy) => copy.registry !== undefined),
      ]),
    ).toEqual([
      ["identical", false],
      ["identical", true],
      ["name", false],
    ]);

    expect(await contract.violations(aireg, ["status"], "status")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("sync --json", () => {
  const contract = outputContract("sync");

  test("sync, its dry run and resolve print data their schema describes", async ({
    aireg,
    project,
    tmp,
  }) => {
    const reg = join(tmp, "reg");
    const maker = join(tmp, "maker");
    const skill = join(maker, "lint", "SKILL.md");
    // Each publish from the maker moves the registry's copy past what the project holds.
    const publish = async (extra: string) => {
      await writeFile(skill, skillBody("lint", "Lints.", extra));
      const sent = await aireg(["publish", "lint", "--to", `${reg}/team`, "-y"], { cwd: maker });
      expect(sent.code, sent.stderr).toBe(0);
    };
    await mkdir(join(maker, "lint"), { recursive: true });
    expect((await aireg(["registry", "init", reg, "--name", "team", "-y"])).code).toBe(0);
    await publish("One.\n");
    expect((await aireg(["init", "-y", "--for", "claude-code"])).code).toBe(0);
    expect((await aireg(["registry", "add", reg])).code).toBe(0);
    const added = await aireg(["add", "team/team/skill/lint", "-y"]);
    expect(added.code, added.stderr).toBe(0);

    expect(await contract.violations(aireg, ["sync", "--dry-run"], "sync")).toBe("");
    await publish("Two.\n");
    expect(await contract.violations(aireg, ["sync"], "sync")).toBe("");

    await appendFile(join(project, ".claude", "skills", "lint", "SKILL.md"), "Mine.\n");
    await publish("Three.\n");
    expect((await aireg(["sync"])).code).toBe(3);
    const theirs = ["sync", "resolve", "lint", "--theirs"];
    expect(await contract.violations(aireg, theirs, "resolve")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("unlock --json", () => {
  const contract = outputContract("unlock");

  test("unlock prints data its schema describes, held, free and cleared", async ({
    aireg,
    project,
  }) => {
    await writeManifestIn(project, "targets:\n  - claude\nregistries: {}\nartifacts: []\n");
    expect(await contract.violations(aireg, ["unlock"], "unlock")).toBe("");

    // A holder no process answers for, as a writer that died leaves behind.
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
    expect(await contract.violations(aireg, ["unlock"], "unlock")).toBe("");
    expect(await contract.violations(aireg, ["unlock", "held"], "unlock")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("publish --json", () => {
  const contract = outputContract("publish");

  // An agent with companion files and a dependency, an export kept back, and a blocked version
  // fill every optional key.
  const MANIFEST = `exports:
  - skills
  - path: skills/draft
    publish: false
  - path: agents/helper
    depends_on: [./skills/review]
publish:
  to: ./registry/team
`;

  async function write(path: string, body: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }

  test("publish prints data its schema describes, sent, planned and kept back", async ({
    aireg,
    project,
    git,
  }) => {
    await git.init(project);
    await write(join(project, "skills", "review", "SKILL.md"), skillBody("review"));
    await write(join(project, "skills", "draft", "SKILL.md"), skillBody("draft"));
    const agent = join(project, "agents", "helper");
    await write(join(agent, "AGENT.md"), "---\nname: helper\ndescription: Helps.\n---\nHelp.\n");
    await write(join(agent, "notes", "STYLE.md"), "Be brief.\n");
    await writeManifestIn(project, MANIFEST);
    await git.commit(project);
    const made = await aireg(["registry", "init", "registry", "--name", "team", "-y"]);
    expect(made.code, made.stderr).toBe(0);

    expect(await contract.violations(aireg, ["publish", "-y"], "publish")).toBe("");
    await write(join(agent, "notes", "STYLE.md"), "Be briefer.\n");
    await write(join(project, "skills", "review", "SKILL.md"), skillBody("review", "Reviews."));
    await git.commit(project);
    expect(await contract.violations(aireg, ["publish", "--dry-run"], "publish")).toBe("");
    const kept = ["publish", "skills/draft", "--dry-run"];
    expect(await contract.violations(aireg, kept, "publish")).toBe("");
    const versions = join(project, "registry/artifacts/team/skill/review/versions.json");
    const document = JSON.parse(await readFile(versions, "utf8")) as {
      versions: { status?: string; reason?: string }[];
    };
    for (const row of document.versions)
      Object.assign(row, { status: "blocked", reason: "unsafe" });
    await writeFile(versions, JSON.stringify(document));
    expect(await contract.violations(aireg, ["publish", "--dry-run"], "publish")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});
