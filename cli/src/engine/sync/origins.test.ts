import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import type { Step } from "#core/config/model.ts";
import { emptyLock, type Lock, writeLock } from "#core/lock.ts";
import { roots as makeRoots, type Roots } from "#core/store/paths.ts";
import { test } from "#test/kit/fixtures.ts";
import { applyOrigins, surveyOrigins, takeIntoOrigins } from "./origins.ts";

let home: string;
let roots: Roots;

function step(over: Partial<Step> = {}): Step {
  return {
    name: "mine",
    kind: "origins",
    needs: [],
    to: "kit/mine",
    select: [{ from: join(home, ".claude", "skills") }],
    policy: "on",
    extra: {},
    ...over,
  };
}

const origin = () => join(home, ".claude", "skills", "my-helper", "SKILL.md");
const copy = () =>
  join(home, ".registry", "artifacts", "kit", "mine", "skills", "my-helper", "SKILL.md");

async function write(body: string): Promise<void> {
  await mkdir(join(home, ".claude", "skills", "my-helper"), { recursive: true });
  await writeFile(origin(), `---\nname: my-helper\ndescription: mine\n---\n${body}\n`);
}

async function runOnce(lock: Lock, steps = [step()]): Promise<void> {
  await applyOrigins(await surveyOrigins(steps, lock, roots), lock, roots);
}

test.beforeEach(async ({ tmp }) => {
  home = tmp;
  roots = makeRoots("project", home);
});

describe("an origins step", () => {
  test("keeps the copy and the row of an origin that is gone", async () => {
    await write("One.");
    const lock = emptyLock();
    await runOnce(lock);
    await rm(join(home, ".claude", "skills", "my-helper"), { recursive: true });

    await runOnce(lock);
    // A step that deletes is a step that deletes by accident.
    expect(await readFile(copy(), "utf8")).toContain("One.");
    expect(lock.artifacts["mine/my-helper"]).toBeDefined();
  });
});

describe("takeIntoOrigins", () => {
  test("writes the registry's copy into your folder, and keeps yours in backups", async () => {
    await write("One.");
    const lock = emptyLock();
    await runOnce(lock);
    await writeLock(roots, lock);
    await writeFile(copy(), "---\nname: my-helper\ndescription: mine\n---\nTheirs.\n");
    await write("Mine.");

    const [taken] = await takeIntoOrigins(roots, ["mine/my-helper"], "20260101T000000Z");
    expect(taken?.written).toBe(true);
    expect(await readFile(origin(), "utf8")).toContain("Theirs.");
    expect(await readFile(join(taken?.backup ?? "", "SKILL.md"), "utf8")).toContain("Mine.");
  });
});

describe("an origins step over a folder holding a link", () => {
  test("refuses the folder rather than copying what the link points at", async () => {
    await write("One.");
    await writeFile(join(home, "outside-secret"), "CANARY");
    await symlink(
      join(home, "outside-secret"),
      join(home, ".claude", "skills", "my-helper", "notes.md"),
    );
    const lock = emptyLock();
    const outcomes = await surveyOrigins([step()], lock, roots);

    expect(outcomes.map(({ state, reason }) => ({ state, reason }))).toEqual([
      {
        state: "refused",
        reason: "my-helper/notes.md is a symlink; an artifact holds regular files only",
      },
    ]);
    await applyOrigins(outcomes, lock, roots);
    await expect(lstat(copy())).rejects.toThrow();
    expect(lock.artifacts["mine/my-helper"]).toBeUndefined();
  });
});
