import { expect, test } from "vitest";
import { mcpJson } from "#core/target/codecs/mcp-json.ts";
import type { McpJsonCodec } from "#core/target/contract.ts";
import { geminiCli } from "#targets/gemini-cli.ts";

const mapping = geminiCli.kinds.mcp_server;
const codec = (mapping?.shape === "config" ? mapping.codec : undefined) as McpJsonCodec;

// Gemini CLI reads a bare url as streamable HTTP, and expands a secret only in a header.
test("writes SSE and HTTP servers the way Gemini CLI reads them", () => {
  expect(mcpJson({ transport: "sse", url: "https://x.test/sse", headers: {} }, codec)).toEqual({
    type: "sse",
    url: "https://x.test/sse",
  });
  const http = {
    transport: "streamable-http" as const,
    url: "https://x.test/mcp",
    headers: { Authorization: ["Bearer ", { secret: "TOKEN" }] },
  };
  expect(mcpJson(http, codec)).toEqual({
    httpUrl: "https://x.test/mcp",
    headers: { Authorization: `Bearer \${TOKEN}` },
  });
});
