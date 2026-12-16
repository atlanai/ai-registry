import { expect, test, vi } from "vitest";
import { emptyRegistryConfig } from "#core/config/model.ts";
import { type ReleaseStamp, releaseStamp } from "#core/release/stamp.ts";
import { type DaemonProbe, probeDaemon } from "#daemon/process/lifecycle.ts";
import { liveDaemonPid } from "#daemon/process/pid-file.ts";
import { daemonCheck } from "./daemon.ts";

vi.mock("#daemon/process/lifecycle.ts", () => ({ probeDaemon: vi.fn() }));
vi.mock("#core/release/stamp.ts", () => ({ releaseStamp: vi.fn() }));
vi.mock("#daemon/process/pid-file.ts", () => ({ liveDaemonPid: vi.fn() }));

const stamped = {} as ReleaseStamp;

// A newer daemon is a problem too: any job command from this aireg would replace it.
test.each<[string, DaemonProbe, ReleaseStamp | undefined, string | undefined]>([
  ["an older daemon", { status: "outdated", pid: 1 }, stamped, "aireg daemon start"],
  ["a newer daemon", { status: "ready", version: "999.0.0" }, stamped, "aireg self update"],
  [
    "a newer daemon on a build that cannot update",
    { status: "ready", version: "999.0.0" },
    undefined,
    undefined,
  ],
])("flags %s with the fix that settles it", async (_name, probe, stamp, fix) => {
  vi.mocked(probeDaemon).mockResolvedValue(probe);
  vi.mocked(releaseStamp).mockReturnValue(stamp);
  const check = await daemonCheck(emptyRegistryConfig());
  expect(check.ok).toBe(false);
  expect(check.fix).toBe(fix);
});

test("tells this home's daemon, too busy to answer, from another program at its socket", async () => {
  vi.mocked(probeDaemon).mockResolvedValue({ status: "foreign" });
  vi.mocked(liveDaemonPid).mockResolvedValue(4242);
  expect(await daemonCheck(emptyRegistryConfig())).toMatchObject({
    ok: false,
    detail: expect.stringContaining("may be busy"),
    fix: "aireg logs --daemon --since 1h --level warn --tail 100",
  });
  vi.mocked(liveDaemonPid).mockResolvedValue(undefined);
  expect(await daemonCheck(emptyRegistryConfig())).toEqual({
    name: "daemon",
    ok: false,
    detail: "another program answers at its socket",
  });
});
