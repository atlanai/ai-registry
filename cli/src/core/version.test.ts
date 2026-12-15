import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { NODE_REQUIREMENT, nodeTooOld } from "./version.ts";

const requirement = "^22.23.4 || ^24.22.1 || >=26.12.1";

describe("nodeTooOld", () => {
  test.each(["22.23.3", "24.22.1-rc.1"])(
    "refuses unpatched or unsupported Node.js %s",
    (version) => {
      expect(nodeTooOld(version)).toBe(
        `aireg requires Node.js ${requirement}; this is ${version}.`,
      );
    },
  );

  test("holds the same requirement as the package's engines field", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { engines: { node: string } };
    expect(manifest.engines.node).toBe(NODE_REQUIREMENT);
    expect(NODE_REQUIREMENT).toBe(requirement);
  });
});
