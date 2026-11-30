import { join } from "node:path";
import { expect, vi } from "vitest";
import { registry } from "#test/kit/builders/registry.ts";
import { test as base } from "#test/kit/fixtures.ts";
import { validateRoot } from "./validate.ts";

const held = vi.hoisted(() => ({ paths: [] as string[], active: 0, peak: 0 }));

vi.mock("#adapter/files.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#adapter/files.ts")>();
  return {
    ...actual,
    readRegular: (root: string, path: string, verified?: Set<string>) => {
      held.paths.push(path);
      return actual.readRegular(root, path, verified);
    },
  };
});

vi.mock("#core/fs/tree.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#core/fs/tree.ts")>();
  return {
    ...actual,
    authored: async (root: string) => {
      held.active += 1;
      held.peak = Math.max(held.peak, held.active);
      try {
        return await actual.authored(root);
      } finally {
        held.active -= 1;
      }
    },
  };
});

const test = base.extend("root", ({ tmp }) => join(tmp, "registry"));

test("reads each released artifact.json once", async ({ root }) => {
  await registry(root, { name: "team" })
    .skill("eng/lint@1.0.0", { description: "Lint it." })
    .skill("eng/lint@1.1.0", { description: "Lint it." })
    .skill("eng/format@2.0.0", { description: "Format it." })
    .write();
  held.paths = [];

  const { problems } = await validateRoot(root);

  expect(problems).toEqual([]);
  const envelopes = held.paths.filter((path) => path.endsWith("/artifact.json"));
  expect(envelopes.toSorted()).toEqual([
    "artifacts/eng/skill/format/2.0.0/artifact.json",
    "artifacts/eng/skill/lint/1.0.0/artifact.json",
    "artifacts/eng/skill/lint/1.1.0/artifact.json",
  ]);
});

test("checks the version folders of different artifacts at the same time", async ({ root }) => {
  let built = registry(root, { name: "team" });
  for (const name of ["a", "b", "c", "d"]) built = built.skill(`eng/${name}@1.0.0`, {});
  await built.write();
  held.peak = 0;

  const { problems } = await validateRoot(root);

  expect(problems).toEqual([]);
  expect(held.peak).toBeGreaterThan(1);
});
