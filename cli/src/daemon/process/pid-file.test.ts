import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { readDaemonPid, releaseDaemonPid, writeDaemonPid } from "./pid-file.ts";

describe("releasing the pid file", () => {
  test("removes only its own pid, so a redundant daemon exiting leaves the live one's", async ({
    tmp,
  }) => {
    const env = { ...process.env, AIREG_HOME: tmp };
    await writeDaemonPid(4242, env);
    await releaseDaemonPid(process.pid, env);
    expect(await readDaemonPid(env)).toBe(4242);
    await writeDaemonPid(process.pid, env);
    await releaseDaemonPid(process.pid, env);
    expect(await readDaemonPid(env)).toBeUndefined();
  });
});
