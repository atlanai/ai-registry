import { EventEmitter } from "node:events";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { runHandoff, stableHandoff } from "./stable-launch.ts";

async function layout(home: string, current: string) {
  const cli = join(home, "cli");
  await mkdir(join(cli, current), { recursive: true });
  await writeFile(join(cli, current, "aireg"), "");
  await symlink(current, join(cli, "current"));
  await writeFile(join(cli, "aireg"), "");
  return { env: { AIREG_HOME: home }, stable: join(cli, "aireg"), cli };
}

describe.skipIf(process.platform === "win32")("stableHandoff", () => {
  test("hands a fixed copy that is not current's version to current", async ({ tmp }) => {
    const { env, stable, cli } = await layout(tmp, "0.1.18");
    expect(stableHandoff(env, stable, "0.1.17", "darwin")).toMatch(
      new RegExp(`${join("0.1.18", "aireg")}$`),
    );
    expect(stableHandoff(env, stable, "0.1.18", "darwin")).toBeUndefined();
    expect(stableHandoff(env, join(cli, "0.1.18", "aireg"), "0.1.17", "darwin")).toBeUndefined();
    expect(stableHandoff(env, stable, "0.1.17", "linux")).toBeUndefined();
  });

  test("runs the daemon itself when there is no current to follow", async ({ tmp }) => {
    await mkdir(join(tmp, "cli"), { recursive: true });
    await writeFile(join(tmp, "cli", "aireg"), "");
    const env = { AIREG_HOME: tmp };
    expect(stableHandoff(env, join(tmp, "cli", "aireg"), "0.1.17", "darwin")).toBeUndefined();
  });
});

describe("runHandoff", () => {
  function fakeChild() {
    const child = Object.assign(new EventEmitter(), { kill: () => true });
    const spawn = (() => child) as unknown as Parameters<typeof runHandoff>[1];
    return { child, spawn };
  }

  test("exits as the daemon does, so launchd restarts only a failure", async () => {
    const { child, spawn } = fakeChild();
    const exit = runHandoff("/x/aireg", spawn);
    child.emit("exit", 75, null);
    expect(await exit).toBe(75);
  });

  test("reports a daemon killed by a signal as the shell would", async () => {
    const { child, spawn } = fakeChild();
    const exit = runHandoff("/x/aireg", spawn);
    child.emit("exit", null, "SIGTERM");
    expect(await exit).toBe(143);
  });

  test("fails when the daemon cannot start", async () => {
    const { child, spawn } = fakeChild();
    const exit = runHandoff("/x/aireg", spawn);
    child.emit("error", new Error("ENOENT"));
    expect(await exit).toBe(1);
  });
});
