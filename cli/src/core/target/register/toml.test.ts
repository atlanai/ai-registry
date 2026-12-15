import { describe, expect, test } from "vitest";
import { readTable, setKeys } from "./toml.ts";

const PLUGIN = ["plugins", "sales@acme-prod"];
const HEADING = '[plugins."sales@acme-prod"]';
const MARKETPLACE = ["marketplaces", "acme-prod"];
const CACHE = "/tmp/home/.codex/plugins/cache/acme-prod";

describe("TOML tables", () => {
  test("rewrites its keys in place and keeps a person's", () => {
    const start = `${HEADING}\nenabled = false\napproval = "never"\n\n[other]\nx = 1\n`;
    expect(setKeys(start, PLUGIN, { enabled: true })).toBe(
      `${HEADING}\nenabled = true\napproval = "never"\n\n[other]\nx = 1\n`,
    );
    const ours = `[marketplaces.acme-prod]\nsource_type = "local"\nsource = "/old"\nnote = 1\n`;
    const next = setKeys(ours, MARKETPLACE, { source_type: "local", source: CACHE });
    expect(next).toBe(
      `[marketplaces.acme-prod]\nsource_type = "local"\nsource = "${CACHE}"\nnote = 1\n`,
    );
    expect(setKeys(next, MARKETPLACE, { source_type: "local", source: CACHE })).toBe(next);
  });

  test("escapes a Windows path and reads it back", () => {
    const path = "C:\\Users\\ada\\.codex\\plugins\\cache\\acme-prod";
    const next = setKeys("", MARKETPLACE, { source: path });
    expect(next).toContain('source = "C:\\\\Users\\\\ada\\\\.codex');
    expect(readTable(next, MARKETPLACE)?.source).toBe(path);
  });

  test("keeps CRLF line endings", () => {
    const next = setKeys("a = 1\r\n", PLUGIN, { enabled: true });
    expect(next).toBe(`a = 1\r\n\r\n${HEADING}\r\nenabled = true\r\n`);
  });
});
