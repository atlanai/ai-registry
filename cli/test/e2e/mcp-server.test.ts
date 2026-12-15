import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { fileTest as test } from "#test/kit/fixtures.ts";

const ACME = join(import.meta.dirname, "..", "..", "..", "examples", "acme-registry");

let root: string;

test.beforeAll(async ({ tmp }) => {
  root = join(tmp, "acme");
  await cp(ACME, root, { recursive: true });
});

describe("an MCP server in a registry that lists the kind", () => {
  const folder = (...rest: string[]) =>
    join(root, "artifacts", "engineering", "mcp_server", "weather", ...rest);
  const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));

  test("starts from a server.json, not from the envelope's spec", async ({ aireg }) => {
    const engineering = join(root, "artifacts", "engineering");
    expect((await aireg(["mcp", "new", "weather", "-y"], { cwd: engineering })).code).toBe(0);

    expect(await json(folder("0.1.0", "server.json"))).toEqual({
      $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
      name: "TODO",
      description: "TODO",
      version: "0.1.0",
    });
    const index = await aireg(["registry", "index"], { cwd: root });
    expect(index.code).not.toBe(0);
    expect(index.stderr).toContain("server.json: `name` is still TODO");
  });

  test("indexes it once filled in, and bumps it only with server.json's version", async ({
    aireg,
  }) => {
    const server = await json(folder("0.1.0", "server.json"));
    const filled = { ...server, name: "com.example/weather", description: "Forecasts." };
    filled.remotes = [{ type: "streamable-http", url: "https://weather.example.com/mcp" }];
    await writeFile(folder("0.1.0", "server.json"), `${JSON.stringify(filled, undefined, 2)}\n`);
    expect((await aireg(["registry", "index"], { cwd: root })).code).toBe(0);

    const bump = ["mcp", "bump", "weather", "minor", "--namespace", "engineering"];
    expect((await aireg(bump, { cwd: root })).code).toBe(0);
    const stale = await aireg(["registry", "validate"], { cwd: root });
    expect(stale.code).not.toBe(0);
    expect(stale.stderr + stale.stdout).toContain(
      "server.json is version 0.1.0 but sits in 0.2.0/",
    );

    const bumped = { ...filled, version: "0.2.0" };
    await writeFile(folder("0.2.0", "server.json"), `${JSON.stringify(bumped, undefined, 2)}\n`);
    expect((await aireg(["registry", "index"], { cwd: root })).code).toBe(0);
    expect((await aireg(["registry", "validate"], { cwd: root })).code).toBe(0);
    const envelope = await json(folder("0.2.0", "artifact.json"));
    expect(envelope.metadata.version).toBe("0.2.0");
    expect(envelope.spec).toEqual({ name: "weather", description: "Forecasts." });
  });
});

describe("importing an MCP server", () => {
  const issues = (...rest: string[]) =>
    join(root, "artifacts", "engineering", "mcp_server", "issue-tracker", "1.2.0", ...rest);

  test("refuses a server.json the MCP Registry schema rejects, or a folder without one", async ({
    aireg,
    tmp,
  }) => {
    const engineering = join(root, "artifacts", "engineering");
    const unnamed = join(tmp, "unnamed");
    await mkdir(unnamed, { recursive: true });
    const server = JSON.parse(await readFile(issues("server.json"), "utf8"));
    await writeFile(join(unnamed, "server.json"), JSON.stringify({ ...server, name: "issues" }));
    const rejected = await aireg(["mcp", "new", "--from", unnamed, "-y"], { cwd: engineering });
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain('server.json: `name` "issues" does not match');

    const readmeOnly = join(tmp, "readme-only");
    await mkdir(readmeOnly, { recursive: true });
    await writeFile(join(readmeOnly, "README.md"), "# Issues\n");
    const missing = await aireg(["mcp", "new", "--from", readmeOnly, "-y"], { cwd: engineering });
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("has no server.json.");
    expect(missing.stderr).not.toContain("front matter");
  });
});
