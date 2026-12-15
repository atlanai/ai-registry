import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { NAME } from "#core/product.ts";
import { cliClient, RpcClient } from "#daemon/rpc/client.ts";
import { FrameDecoder } from "#daemon/rpc/frames.ts";
import { PROTOCOL_VERSION } from "#daemon/rpc/methods.ts";
import { encodeMessage } from "#daemon/rpc/protocol.ts";
import { RpcServer } from "#daemon/rpc/server.ts";
import { homeTest } from "#test/kit/fixtures.ts";

const paths: string[] = [];

function endpoint(): string {
  const path = join(tmpdir(), `aireg-hs-${randomUUID().slice(0, 8)}.sock`);
  paths.push(path);
  return path;
}

describe.skipIf(process.platform === "win32")("connecting to the daemon", () => {
  afterEach(async () => {
    for (const path of paths.splice(0)) await rm(path, { force: true });
  });

  test("sends nothing to a socket another user owns", async () => {
    const server = new RpcServer();
    const asked: string[] = [];
    server.method("initialize", async () => {
      asked.push("initialize");
      return {};
    });
    const path = endpoint();
    await server.listen(path);
    // The socket is this process's, so the client is told it runs as someone else.
    const uid = process.getuid?.() ?? 0;
    const as = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    try {
      await expect(RpcClient.connect(path, cliClient("1.0.0"))).rejects.toThrow(path);
      expect(asked).toEqual([]);
    } finally {
      as.mockRestore();
      await server.close();
    }
  });
});

interface BareDaemon {
  path: string;
  methods: string[];
  close(): Promise<void>;
}

/** Answers initialize as the daemon does, signing the client's challenge with `sign`. */
async function bareDaemon(sign: (challenge: unknown) => string | undefined): Promise<BareDaemon> {
  const name = `rpc-bare-${randomUUID().slice(0, 8)}`;
  const path =
    process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
  const peers: Socket[] = [];
  const methods: string[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    peers.push(socket);
    const decoder = new FrameDecoder("the test client");
    socket.on("data", (chunk) => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      for (const message of decoder.push(bytes)) {
        if ("method" in message) methods.push(message.method);
        if (!("id" in message) || !("method" in message) || message.method !== "initialize") {
          continue;
        }
        const { challenge } = message.params as { challenge?: unknown };
        socket.write(
          encodeMessage({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: PROTOCOL_VERSION,
              server: { name: NAME, version: "1.0.0" },
              daemon: { instanceId: "d", startedAtMs: 1, serverNowMs: 2 },
              proof: sign(challenge),
            },
          }),
        );
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return {
    path,
    methods,
    async close() {
      for (const socket of peers) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
      if (process.platform !== "win32") await rm(path, { force: true });
    },
  };
}

homeTest("sends nothing more to a daemon that cannot prove it runs as you", async () => {
  const daemon = await bareDaemon(() => "0".repeat(64));
  try {
    await expect(RpcClient.connect(daemon.path, cliClient("1.0.0"))).rejects.toThrow(
      "could not prove it runs as you",
    );
    expect(daemon.methods).toEqual(["initialize"]);
  } finally {
    await daemon.close();
  }
});
