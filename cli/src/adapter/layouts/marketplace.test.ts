import { join } from "node:path";
import { expect } from "vitest";
import { skillsFolder } from "#test/kit/builders/layouts.ts";
import { test } from "#test/kit/fixtures.ts";
import { marketplaceLayout } from "./marketplace.ts";
import { openTree } from "./tree.ts";

test("a marketplace never reads a plugin source that leaves it", async ({ tmp }) => {
  const root = await skillsFolder(join(tmp, "mkt"))
    .json(".claude-plugin/marketplace.json", {
      name: "acme-tools",
      owner: { name: "Acme" },
      plugins: [{ name: "out", source: "./../elsewhere" }],
    })
    .write();
  const found = await marketplaceLayout.enumerate(await openTree(root), {
    namespace: "mkt",
    rootName: "mkt",
  });
  expect(found.warnings).toEqual([
    'Skipped "out": its source, "./../elsewhere", is not a folder inside the marketplace.',
  ]);
});
