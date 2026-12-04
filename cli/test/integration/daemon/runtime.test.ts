import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, vi } from "vitest";
import { DAEMON_STDERR_FILE, logPath } from "#core/log/sink.ts";
import { toolHome } from "#core/store/paths.ts";
import { cliClient } from "#daemon/rpc/client.ts";
import { listening, rpcEndpoint } from "#daemon/rpc/endpoint.ts";
import { runDatabasePath } from "#daemon/runs/store.ts";
import { RUN_SCHEMA, RUN_SCHEMA_VERSION } from "#daemon/runs/store-schema.ts";
import { CONVERT_AFTER_MS, runDaemon } from "#daemon/runtime.ts";
import { test } from "#test/kit/fixtures.ts";

describe("daemon runtime", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  test("trims its stderr capture while it runs, not only when it starts", async ({ daemon }) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await daemon.start();
    const capture = logPath(toolHome(), DAEMON_STDERR_FILE);
    await mkdir(dirname(capture), { recursive: true });
    await writeFile(capture, Buffer.alloc(6 * 1024 * 1024, 0x61));
    vi.advanceTimersByTime(15_000);
    expect((await stat(capture)).size).toBe(0);
    expect((await stat(`${capture}.1`)).size).toBe(6 * 1024 * 1024);
  });

  test("makes an old history file shrinkable once it answers, not while it starts", async ({
    daemon,
  }) => {
    const path = runDatabasePath();
    await mkdir(dirname(path), { recursive: true });
    const old = new DatabaseSync(path);
    old.exec(`PRAGMA journal_mode=WAL; ${RUN_SCHEMA} PRAGMA user_version=${RUN_SCHEMA_VERSION};`);
    old.close();
    const mode = () => {
      const database = new DatabaseSync(path, { readOnly: true });
      try {
        return (database.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number })
          .auto_vacuum;
      } finally {
        database.close();
      }
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await daemon.start();
    expect(mode()).toBe(0);
    vi.advanceTimersByTime(CONVERT_AFTER_MS);
    expect(mode()).toBe(2);
  });

  test("exits cleanly when another daemon owns the socket, dropping a token it inherited in any case", async ({
    daemon,
  }) => {
    await daemon.start();
    vi.stubEnv("aireg_token_kit", "synthetic-token");
    await expect(runDaemon("test")).resolves.toBe(0);
    expect(process.env.aireg_token_kit).toBeUndefined();
  });

  test("closes on shutdown so a newer CLI can bind", async ({ daemon }) => {
    const { client } = await daemon.start(cliClient("test"));
    expect(await client.request("shutdown", {})).toEqual({ ok: true });
    client.close();
    await vi.waitFor(async () => expect(await listening(rpcEndpoint())).toBe(false));
  });
});
