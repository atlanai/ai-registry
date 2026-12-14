import { beforeEach, expect, test, vi } from "vitest";
import { probeDaemon, recycleDaemon } from "#daemon/process/lifecycle.ts";
import { update } from "./update.ts";

vi.mock("#daemon/process/lifecycle.ts", () => ({
  probeDaemon: vi.fn(),
  recycleDaemon: vi.fn(async () => {}),
}));
vi.mock("#self/install.ts", () => ({ installedVersion: vi.fn(async () => "0.2.0") }));
vi.mock("#self/release.ts", () => ({ resolveRelease: vi.fn(async () => ({ version: "0.2.0" })) }));
vi.mock("#self/update-cache.ts", () => ({
  cacheFrom: vi.fn(() => ({})),
  writeUpdateCache: vi.fn(async () => {}),
}));
vi.mock("#self/minimum-update.ts", () => ({ installRelease: vi.fn(async () => {}) }));

const options = { dryRun: false, force: false, check: false, rollback: false };

beforeEach(() => vi.mocked(recycleDaemon).mockClear());

test("already on the latest version, restarts a daemon still running an older one", async () => {
  vi.mocked(probeDaemon).mockResolvedValue({ status: "ready", version: "0.1.9" });
  expect((await update(options)).action).toBe("already-latest");
  expect(recycleDaemon).toHaveBeenCalledWith(expect.stringContaining("0.2.0"), "0.2.0");
});

test("leaves a daemon on the latest version, or none, alone", async () => {
  vi.mocked(probeDaemon).mockResolvedValue({ status: "ready", version: "0.2.0" });
  await update(options);
  vi.mocked(probeDaemon).mockResolvedValue({ status: "down" });
  await update(options);
  expect(recycleDaemon).not.toHaveBeenCalled();
});
