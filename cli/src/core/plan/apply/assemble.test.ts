import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { assemble } from "./assemble.ts";

let root: string;
const projection = () => join(root, "projection");
const content = () => join(root, "content");

test.beforeEach(async ({ tmp }) => {
  root = tmp;
});
async function publish(kindDir: string, leaf: string): Promise<void> {
  const dir = join(content(), kindDir);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, leaf), "body\n");
}

// One directory serves every target only if every kind the namespace publishes is linked.
describe("assembling a projection", () => {
  test("copies a file on Windows, where a junction reaches only a folder", async () => {
    await publish("skills", "lint");
    await writeFile(join(content(), ".mcp.json"), '{"mcpServers":{}}\n');
    const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      await assemble(projection(), content(), ["claude-code"]);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    const mcp = join(projection(), ".mcp.json");
    expect((await lstat(mcp)).isSymbolicLink()).toBe(false);
    expect(await readFile(mcp, "utf8")).toBe('{"mcpServers":{}}\n');
  });
});
