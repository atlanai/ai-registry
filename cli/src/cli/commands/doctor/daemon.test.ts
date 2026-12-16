import { expect, test, vi } from "vitest";
import { emptyRegistryConfig } from "#core/config/model.ts";
import { releaseStamp } from "#core/release/stamp.ts";
import { probeDaemon } from "#daemon/process/lifecycle.ts";
import { daemonCheck } from "./daemon.ts";

vi.mock("#daemon/process/lifecycle.ts", () => ({ probeDaemon: vi.fn() }));
vi.mock("#core/release/stamp.ts", () => ({ releaseStamp: vi.fn() }));

test("flags a newer daemon, which any job command from this aireg would replace", async () => {
  vi.mocked(probeDaemon).mockResolvedValue({ status: "ready", version: "999.0.0" });
  vi.mocked(releaseStamp).mockReturnValue(undefined);
  expect(await daemonCheck(emptyRegistryConfig())).toMatchObject({ ok: false });
  expect(await daemonCheck(emptyRegistryConfig())).not.toHaveProperty("fix");
});
