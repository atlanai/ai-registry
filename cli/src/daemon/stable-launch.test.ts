import { EventEmitter } from "node:events";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { runHandoff, stableHandoff } from "./stable-launch.ts";

describe.skipIf(process.platform === "win32")("stableHandoff", () => {
  test("hands the fixed copy's daemon to current only when versions differ", async ({ tmp }) => {
    const cli = join(tmp, "cli");
    await mkdir(join(cli, "0.1.18"), { recursive: true });
    await writeFile(join(cli, "0.1.18", "aireg"), "");
    await writeFile(join(cli, "aireg"), "");
    const env = { AIREG_HOME: tmp };
    const stable = join(cli, "aireg");
    expect(stableHandoff(env, stable, "0.1.17", "darwin")).toBeUndefined();
    await symlink("0.1.18", join(cli, "current"));
    expect(stableHandoff(env, stable, "0.1.17", "darwin")).toMatch(/0\.1\.18\/aireg$/);
    expect(stableHandoff(env, stable, "0.1.18", "darwin")).toBeUndefined();
    expect(stableHandoff(env, join(cli, "0.1.18", "aireg"), "0.1.17", "darwin")).toBeUndefined();
    expect(stableHandoff(env, stable, "0.1.17", "linux")).toBeUndefined();
  });
});

test("exits as the daemon does, so launchd restarts only a failure", async () => {
  const exits = [];
  for (const [code, signal] of [
    [75, null],
    [null, "SIGTERM"],
  ] as const) {
    const child = Object.assign(new EventEmitter(), { kill: () => true });
    const exit = runHandoff("/x/aireg", (() => child) as never);
    child.emit("exit", code, signal);
    exits.push(await exit);
  }
  expect(exits).toEqual([75, 143]);
});
