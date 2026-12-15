import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { exists } from "#core/fs/tree.ts";
import { roots as makeRoots, type Roots } from "#core/store/paths.ts";
import { emptyPlan } from "#test/kit/builders/plan.ts";
import { test } from "#test/kit/fixtures.ts";
import { apply } from "./apply.ts";

let home: string;
let roots: Roots;
let source: string;
let outside: string;

test.beforeEach(async ({ tmp }) => {
  home = tmp;
  vi.stubEnv("AIREG_HOME", join(home, "aireg"));
  roots = makeRoots("project", join(home, "project"));
  source = join(home, "source");
  outside = join(home, "outside");
  await mkdir(roots.cwd);
  await mkdir(source);
  await mkdir(outside);
  await writeFile(join(source, "SKILL.md"), "synthetic skill");
  await writeFile(join(outside, "sentinel"), "keep");
});
afterEach(async () => {
  vi.unstubAllEnvs();
});

test.each([".registry", ".registry/artifacts", ".registry/artifacts/acme/skills"])(
  "refuses a redirected %s before copying or journaling",
  async (parent) => {
    const redirected = join(roots.cwd, parent);
    await mkdir(dirname(redirected), { recursive: true });
    await symlink(outside, redirected);
    const plan = emptyPlan();
    plan.actions.push({ kind: "clone", name: "demo", from: source, to: join(redirected, "demo") });

    await expect(
      apply({
        plan,
        roots,
        fetch: async () => {
          throw new Error("unexpected fetch");
        },
        env: process.env,
      }),
    ).rejects.toThrow(/symlink/i);
    expect(await readdir(outside)).toEqual(["sentinel"]);
    expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("keep");
    expect(await exists(roots.applyJournal)).toBe(false);
  },
);

test("refuses a redirected projection before assembling it", async () => {
  const projection = join(roots.artifacts, ".projections", "acme");
  await mkdir(dirname(projection), { recursive: true });
  await symlink(outside, projection);
  const plan = emptyPlan();
  plan.actions.push({
    kind: "link",
    name: "demo",
    target: "claude-code",
    from: join(projection, "demo"),
    to: join(roots.cwd, ".claude", "skills", "demo"),
    copy: false,
    plugin: true,
    content: source,
  });

  await expect(
    apply({
      plan,
      roots,
      fetch: async () => {
        throw new Error("unexpected fetch");
      },
      env: process.env,
    }),
  ).rejects.toThrow(/symlink/i);
  expect(await readdir(outside)).toEqual(["sentinel"]);
});

test("rejects a dangling relative link instead of creating its destination", async () => {
  await mkdir(roots.artifacts, { recursive: true });
  const parent = join(roots.artifacts, "acme");
  await symlink("../../../missing", parent);
  const plan = emptyPlan();
  plan.actions.push({ kind: "clone", name: "demo", from: source, to: join(parent, "demo") });
  await expect(
    apply({
      plan,
      roots,
      fetch: async () => {
        throw new Error("unexpected fetch");
      },
      env: process.env,
    }),
  ).rejects.toThrow(/symlink/i);
  expect(await exists(join(home, "missing"))).toBe(false);
});
