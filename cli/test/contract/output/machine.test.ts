import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { BUILTIN_TARGETS } from "#targets/index.ts";
import { test } from "#test/kit/fixtures.ts";
import { skillBody } from "#test/kit/spec-root.ts";
import { serveUi } from "#test/kit/ui.ts";
import { outputContract } from "./kit.ts";

describe("config --json", () => {
  const contract = outputContract("config");

  test("each config action prints data its schema describes", async ({ aireg }) => {
    expect(await contract.violations(aireg, ["config", "list"], "list")).toBe("");
    expect(await contract.violations(aireg, ["config", "path"], "path")).toBe("");
    expect(await contract.violations(aireg, ["config", "set", "paused", "true"], "set")).toBe("");
    expect(await contract.violations(aireg, ["config", "get", "paused"], "get")).toBe("");
    expect(await contract.violations(aireg, ["config", "unset", "paused"], "unset")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("doctor --json", () => {
  const contract = outputContract("doctor");

  test("doctor prints data its schema describes", async ({ aireg }) => {
    expect(await contract.violations(aireg, ["doctor"], "doctor")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("logs --json", () => {
  const contract = outputContract("logs");

  test("logs prints records its schema describes", async ({ aireg }) => {
    // A command run at debug writes records, so the entries hold real ones.
    await aireg(["config", "list", "--log-level", "debug"]);
    expect(await contract.violations(aireg, ["logs", "--cli"], "logs")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("adapter --json", () => {
  const contract = outputContract("adapter");

  test("each adapter action prints data its schema describes", async ({ aireg, home }) => {
    await mkdir(home.aireg, { recursive: true, mode: 0o700 });
    await writeFile(
      join(home.aireg, "config.yml"),
      "schemaVersion: 1\nrevision: 0\nadapters:\n  acme: ./adapters/acme/1.4.0/adapter.mjs\naccounts: []\njobs: []\n",
    );
    expect(await contract.violations(aireg, ["adapter", "list"], "list")).toBe("");
    expect(
      await contract.violations(aireg, ["adapter", "remove", "acme", "--dry-run"], "remove"),
    ).toBe("");
    expect(await contract.violations(aireg, ["adapter", "remove", "acme"], "remove")).toBe("");
    expect(await contract.violations(aireg, ["adapter", "init", "acme", "--dry-run"], "init")).toBe(
      "",
    );
    expect(await contract.violations(aireg, ["adapter", "init", "acme"], "init")).toBe("");
    // Installing needs a release build's signing keys, which no test build carries.
    expect(contract.unchecked()).toEqual(["install"]);
  });
});

describe("auth --json", () => {
  const contract = outputContract("auth");

  const TOKEN = "synthetic-contract-token";

  /** Signs in with whatever token it is given, and says who that is. */
  const ADAPTER = `export default {
    id: "signs-in", displayName: "Signs in", protocol: 1, artifactKinds: ["skill"],
    dispatch: { hosts: ["registry.acme.example"] },
    capabilities: { pinsSource: false, auth: true },
    auth: {
      login: async ({ token }) => ({
        credential: { type: "bearer", accessToken: token },
        identity: { name: "jane@acme.example", account: "Acme" },
      }),
    },
    connect: async () => ({ resolve: async () => ({ artifacts: [] }), fetch: async () => new Uint8Array(), close: async () => {} }),
  };
  `;

  test("each auth action prints data its schema describes", async ({ aireg, home }) => {
    const adapter = join(home.dir, "signs-in.mjs");
    await writeFile(adapter, ADAPTER);
    await mkdir(home.aireg, { recursive: true, mode: 0o700 });
    await writeFile(
      join(home.aireg, "config.yml"),
      `schemaVersion: 1\nrevision: 0\nadapters:\n  signs-in: ${adapter}\naccounts: []\njobs: []\n`,
    );
    const signIn = ["auth", "login", "acme", "--address", "https://registry.acme.example/team"];
    const piped = (args: readonly string[]) => aireg(args, { input: `${TOKEN}\n` });

    expect(await contract.violations(piped, [...signIn, "--token-stdin"], "login")).toBe("");
    expect(await contract.violations(aireg, ["auth", "list"], "list")).toBe("");
    expect(await contract.violations(aireg, ["auth", "logout", "acme"], "logout")).toBe("");
    expect(await contract.violations(aireg, ["auth", "remove", "acme"], "remove")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("backup --json", () => {
  const contract = outputContract("backup");

  test("each backup action prints data its schema describes", async ({ aireg, home }) => {
    expect(await contract.violations(aireg, ["backup", "list", "-g"], "list")).toBe("");
    const run = join(home.scope, "backups", "20261019T000000Z");
    for (const name of ["lint", "review"]) {
      await mkdir(join(run, "claude-code", "skills", name), { recursive: true });
      await writeFile(join(run, "claude-code", "skills", name, "SKILL.md"), `${name}\n`);
    }
    await mkdir(join(run, "gone", "skills", "old"), { recursive: true });
    await mkdir(join(home.dir, ".claude", "skills", "review"), { recursive: true });
    expect(await contract.violations(aireg, ["backup", "list", "-g"], "list")).toBe("");
    const restore = ["backup", "restore", "20261019T000000Z", "-g"];
    expect(await contract.violations(aireg, restore, "restore")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("self --json", () => {
  const contract = outputContract("self");

  // A rollback dry run reads only the versions on disk, so it needs no release server.
  test("each self action prints data its schema describes", async ({ aireg, home, tmp }) => {
    await mkdir(join(home.aireg, "cli", "0.0.1"), { recursive: true });
    expect(
      await contract.violations(aireg, ["self", "update", "--rollback", "--dry-run"], "update"),
    ).toBe("");

    // Knows no aireg service, so the survey never reaches the real service manager.
    const stubs = join(tmp, "service-managers");
    await mkdir(stubs, { recursive: true });
    for (const name of ["launchctl", "systemctl"]) {
      await writeFile(join(stubs, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    }
    const away = { cwd: home.dir, env: { PATH: `${stubs}:${process.env.PATH}` } };
    const uninstall = ["self", "uninstall", "--dry-run"];
    expect(await contract.violations((args) => aireg(args, away), uninstall, "uninstall")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("targets --json", () => {
  const contract = outputContract("targets");

  const TOOL = {
    id: "tool",
    displayName: "Tool",
    roots: { project: ".tool", user: { default: "~/.tool", env: "TOOL_HOME" } },
    detect: { binary: ["tool"] },
    reads: { skill: ["universal"] },
    kinds: { agent: { shape: "file", subdir: "agents", extension: ".md" } },
  };

  test("each targets action prints data its schema describes", async ({ aireg, home, project }) => {
    await writeFile(join(project, "tool.json"), JSON.stringify(TOOL));
    expect(await contract.violations(aireg, ["targets", "check", "tool.json"], "check")).toBe("");

    // A file of yours and one aireg refuses fill `origin` and `skipped`.
    const files = join(home.aireg, "targets");
    await mkdir(files, { recursive: true });
    await writeFile(join(files, "tool.json"), JSON.stringify(TOOL));
    await writeFile(join(files, "broken.json"), "{");
    expect(await contract.violations(aireg, ["targets"], "targets")).toBe("");

    // Every built-in, so each shape a kind mapping takes is checked.
    for (const id of [...BUILTIN_TARGETS.map((target) => target.id), "tool"]) {
      expect(await contract.violations(aireg, ["targets", "show", id], "show"), id).toBe("");
    }
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("watch --json", () => {
  const contract = outputContract("watch");

  test("each watch action prints data its schema describes", async ({ aireg, home, tmp }) => {
    expect(await contract.violations(aireg, ["watch", "list"], "list")).toBe("");
    const made = await aireg(["registry", "init", join(tmp, "reg"), "--name", "team", "-y"]);
    expect(made.code, made.stderr).toBe(0);
    expect((await aireg(["registry", "add", join(tmp, "reg"), "-g"])).code).toBe(0);
    const skills = join(home.dir, ".claude", "skills");
    await mkdir(join(skills, "notes"), { recursive: true });
    await writeFile(join(skills, "notes", "SKILL.md"), skillBody("notes"));
    const add = ["watch", "add", skills, "--to", "team/personal", "-g"];
    expect(await contract.violations(aireg, add, "add")).toBe("");

    expect(await contract.violations(aireg, ["watch", "list"], "list")).toBe("");
    expect(await contract.violations(aireg, ["watch", "remove", skills, "-g"], "remove")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("ui --json", () => {
  const contract = outputContract("ui");

  // `aireg ui` serves until stopped, so its one line is read from a running server.
  test("ui prints data its schema describes", async ({ home, project }) => {
    const ui = await serveUi(home, project);
    try {
      expect(contract.check("ui", ui.printed.data)).toBe("");
    } finally {
      await ui.stop();
    }
    expect(contract.unchecked()).toEqual([]);
  });
});
