import { expect, test } from "vitest";
import { mcpCodex } from "./mcp-codex.ts";

test("forwards a secret variable by name, and keeps plain values", () => {
  expect(
    mcpCodex({
      transport: "stdio",
      command: "npx",
      args: ["-y", "srv"],
      env: { URL: "https://x.test", TOKEN: [{ secret: "TOKEN" }] },
    }),
  ).toEqual({
    command: "npx",
    args: ["-y", "srv"],
    env: { URL: "https://x.test" },
    env_vars: ["TOKEN"],
  });
});

test("refuses a secret inside a larger value, or under another variable's name", () => {
  const header = { "X-Auth": ["key=", { secret: "K" }] };
  expect(mcpCodex({ transport: "streamable-http", url: "u", headers: header })).toContain("X-Auth");
  expect(
    mcpCodex({ transport: "stdio", command: "x", args: [], env: { A: [{ secret: "B" }] } }),
  ).toContain("variable A");
  expect(
    mcpCodex({ transport: "stdio", command: "x", args: [["--t=", { secret: "T" }]], env: {} }),
  ).toContain("argument");
});
