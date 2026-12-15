import { describe, expect, test } from "vitest";
import { setKeys } from "./toml.ts";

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

  test("refuses to edit a table the file sets some other way", () => {
    for (const text of [
      'plugins."sales@acme-prod".enabled = false\n',
      '[plugins]\n"sales@acme-prod" = { enabled = false }\n',
      '[plugins]\n"sales@acme-prod".enabled = false\n',
      '[[plugins."sales@acme-prod"]]\nenabled = false\n',
    ]) {
      expect(() => setKeys(text, PLUGIN, { enabled: true }), text).toThrow(
        `sets ${HEADING} other than under its own heading`,
      );
    }
  });
});
