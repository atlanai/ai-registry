import { expect, test } from "vitest";
import type { McpEntry } from "#core/mcp/model.ts";
import type { McpJsonCodec } from "#core/target/contract.ts";
import { mcpJson } from "./mcp-json.ts";

const claude: McpJsonCodec = {
  id: "mcp-json",
  secret: { prefix: "${", suffix: "}" },
  type: { "streamable-http": "http", sse: "sse" },
};

const local: McpEntry = {
  transport: "stdio",
  command: "npx",
  args: ["-y", "srv@1.0.0", ["--token=", { secret: "TOKEN" }]],
  env: { URL: "https://x.test", KEY: [{ secret: "KEY" }] },
};

const remote: McpEntry = {
  transport: "streamable-http",
  url: "https://x.test/mcp",
  headers: { Authorization: ["Bearer ", { secret: "T" }] },
};

test("writes a local server's command, and a secret as a reference to its variable", () => {
  expect(mcpJson(local, claude)).toEqual({
    command: "npx",
    args: ["-y", "srv@1.0.0", `--token=\${TOKEN}`],
    env: { URL: "https://x.test", KEY: `\${KEY}` },
  });
});

test("refuses a secret where the target expands none, or when it reads none at all", () => {
  const envOnly: McpJsonCodec = {
    id: "mcp-json",
    secret: { prefix: "$", suffix: "", in: ["env"] },
  };
  expect(mcpJson(local, envOnly)).toContain("secret in args");
  expect(mcpJson(remote, { id: "mcp-json" })).toContain("no way to read one");
});
