import { chmod, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { privateDirectory, rpcEndpoint } from "./endpoint.ts";

const home = { AIREG_HOME: "/nonexistent/aireg-endpoint-test" };
// Short, unlike every other test's `aireg-` folder: macOS caps a socket path at 103 bytes.
const PREFIX = "rt-";

describe.skipIf(process.platform === "win32")("rpcEndpoint", () => {
  test("keeps the socket out of a directory other users can write to", async () => {
    const shared = await mkdtemp(join(tmpdir(), PREFIX));
    await chmod(shared, 0o1777);
    const endpoint = rpcEndpoint({ ...home, XDG_RUNTIME_DIR: shared });
    expect(dirname(dirname(endpoint))).toBe(shared);

    const own = await mkdtemp(join(tmpdir(), PREFIX));
    expect(dirname(rpcEndpoint({ ...home, XDG_RUNTIME_DIR: own }))).toBe(own);
  });
});

describe("rpcEndpoint on Windows", () => {
  const PIPE = /^\\\\\.\\pipe\\aireg-[0-9a-f]{16}-([0-9a-f]{32})$/;

  test("names the pipe with a secret kept in the home, the same on every call", async () => {
    const env = { AIREG_HOME: await mkdtemp(join(tmpdir(), PREFIX)) };
    const name = rpcEndpoint(env, "win32");
    const secret = PIPE.exec(name)?.[1];
    expect(secret).toBeDefined();
    expect(rpcEndpoint(env, "win32")).toBe(name);
    const file = join(env.AIREG_HOME, "state", "pipe-name");
    expect((await readFile(file, "utf8")).trim()).toBe(secret);
  });

  test.skipIf(process.platform === "win32")("keeps the pipe secret to its owner", async () => {
    const env = { AIREG_HOME: await mkdtemp(join(tmpdir(), PREFIX)) };
    rpcEndpoint(env, "win32");
    const file = join(env.AIREG_HOME, "state", "pipe-name");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});

describe.skipIf(process.platform === "win32")("privateDirectory", () => {
  test("creates the directory for this user alone, and refuses one others can enter", async () => {
    const dir = join(await mkdtemp(join(tmpdir(), PREFIX)), "aireg");
    await privateDirectory(dir);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);

    await chmod(dir, 0o755);
    await expect(privateDirectory(dir)).rejects.toThrow(dir);
  });
});
