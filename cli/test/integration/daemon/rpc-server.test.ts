import { randomUUID } from "node:crypto";
import { link, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { RpcServer } from "#daemon/rpc/server.ts";

const paths: string[] = [];
let dir: string;

// Socket paths are length-limited, so a short private folder in the temp root holds them.
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "aireg-rpc-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function endpoint(): string {
  const path = join(dir, `${randomUUID().slice(0, 8)}.sock`);
  paths.push(path);
  return path;
}

/** A hard link outlives the listener's own unlink, leaving a socket nothing answers on. */
async function orphaned(): Promise<string> {
  const bound = endpoint();
  const path = endpoint();
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(bound, resolve));
  await link(bound, path);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return path;
}

describe.skipIf(process.platform === "win32")("the daemon socket", () => {
  afterEach(async () => {
    for (const path of paths.splice(0)) await rm(path, { force: true });
  });

  test("replaces a socket left behind by a daemon that is gone", async () => {
    const server = new RpcServer();
    await expect(server.listen(await orphaned())).resolves.toBeUndefined();
    await server.close();
  });

  test("refuses a path that is not a socket", async () => {
    const path = endpoint();
    await writeFile(path, "not a socket");
    await expect(new RpcServer().listen(path)).rejects.toThrow("will not replace");
  });
});
