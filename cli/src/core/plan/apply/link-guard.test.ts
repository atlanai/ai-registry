import { lstat, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { digest } from "#core/fs/digest.ts";
import type { LinkMode, Lock } from "#core/lock.ts";
import type { Action, Plan } from "#core/plan/model.ts";
import { roots as makeRoots, type Roots } from "#core/store/paths.ts";
import { lock as lockOf } from "#test/kit/builders/lock.ts";
import { emptyPlan } from "#test/kit/builders/plan.ts";
import { test } from "#test/kit/fixtures.ts";
import { apply } from "./apply.ts";

let root: string;
let roots: Roots;
let store: string;

test.beforeEach(async ({ tmp }) => {
  root = join(tmp, "project");
  vi.stubEnv("AIREG_HOME", join(tmp, "aireg"));
  roots = makeRoots("project", root);
  store = join(roots.artifacts, "mkt", "ws", "skills", "hello");
  await mkdir(store, { recursive: true });
  await writeFile(join(store, "SKILL.md"), "theirs\n");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function folder(path: string, body: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "SKILL.md"), body);
}

function linkPlan(recorded?: LinkMode, copy = false): { plan: Plan; lock: Lock } {
  const lock = lockOf()
    .artifact("ws/hello", {
      registry: "mkt",
      id: "skill_1",
      namespace: "ws",
      address: "ws/skills/hello",
      path: ".registry/artifacts/mkt/ws/skills/hello",
      content: "sha256:c",
      version: "1",
      digest: "sha256:d",
      links: [{ target: "universal", path: ".agents/skills/hello", mode: "symlink" }],
    })
    .build();
  return {
    lock,
    plan: {
      ...emptyPlan(),
      actions: [
        {
          kind: "link",
          name: "ws/hello",
          target: "universal",
          from: store,
          to: join(root, ".agents", "skills", "hello"),
          copy,
          ...(recorded === undefined ? {} : { recorded }),
        },
        { kind: "record", lock },
      ],
    },
  };
}

const fetch = () => Promise.reject(new Error("nothing to fetch"));
const dest = () => join(root, ".agents", "skills", "hello");

describe("a link over something already at its destination", () => {
  test("backs up a folder that replaced a link aireg made, then links", async () => {
    await folder(dest(), "MY LOCAL EDIT\n");
    const result = await apply({ plan: linkPlan("symlink").plan, roots, fetch, env: process.env });
    expect((await lstat(dest())).isSymbolicLink()).toBe(true);
    expect(result.kept).toEqual([]);
    const backups = join(root, ".registry", "backups");
    const [stamp] = await readdir(backups);
    expect(
      await readFile(
        join(backups, stamp ?? "", "universal", "skills", "hello", "SKILL.md"),
        "utf8",
      ),
    ).toBe("MY LOCAL EDIT\n");
  });

  test("replaces a copy that still holds what it wrote, and backs up one edited since", async () => {
    const written = (digestOf: string) => {
      const { plan } = linkPlan("copy", true);
      const [action, ...rest] = plan.actions;
      return { ...plan, actions: [{ ...action, written: digestOf } as Action, ...rest] };
    };
    await folder(dest(), "as written\n");
    const wrote = await digest(dest());
    const replaced = await apply({ plan: written(wrote), roots, fetch, env: process.env });
    expect(replaced.backedUp).toEqual([]);
    expect(await readFile(join(dest(), "SKILL.md"), "utf8")).toBe("theirs\n");

    await writeFile(join(dest(), "SKILL.md"), "MY LOCAL EDIT\n");
    const before = await digest(dest(), wrote);
    expect(before).not.toBe(wrote);
    const result = await apply({ plan: written(wrote), roots, fetch, env: process.env });
    expect(await readFile(join(dest(), "SKILL.md"), "utf8")).toBe("theirs\n");
    const moved = result.backedUp[0]?.to ?? "";
    expect(await readFile(join(moved, "SKILL.md"), "utf8")).toBe("MY LOCAL EDIT\n");
  });
});

describe("a destination reached through a target folder that is a link", () => {
  const outside = () => join(root, "outside");

  beforeEach(async () => {
    await folder(join(outside(), "hello"), "NOT AIREG'S\n");
    await mkdir(join(root, ".agents"), { recursive: true });
    await symlink(outside(), join(root, ".agents", "skills"));
  });

  test("keeps a folder there although the lock records a copy", async () => {
    const result = await apply({
      plan: linkPlan("copy", true).plan,
      roots,
      fetch,
      env: process.env,
    });
    expect((await lstat(dest())).isSymbolicLink()).toBe(false);
    expect(await readFile(join(outside(), "hello", "SKILL.md"), "utf8")).toBe("NOT AIREG'S\n");
    expect(result.kept).toEqual([{ name: "ws/hello", path: dest() }]);
  });
});

describe("a recorded link going away", () => {
  function unlinkPlan(mode: LinkMode, digest?: string): Plan {
    const link = { target: "universal", mode, ...(digest === undefined ? {} : { digest }) };
    return { ...emptyPlan(), actions: [{ kind: "unlink", name: "ws/hello", to: dest(), link }] };
  }

  test("moves a folder that replaced the link into the backups, never deletes it", async () => {
    await folder(dest(), "MY LOCAL EDIT\n");
    const result = await apply({ plan: unlinkPlan("symlink"), roots, fetch, env: process.env });
    await expect(lstat(dest())).rejects.toThrow();
    const backups = join(root, ".registry", "backups");
    const [stamp] = await readdir(backups);
    const moved = join(backups, stamp ?? "", "universal", "skills", "hello");
    expect(await readFile(join(moved, "SKILL.md"), "utf8")).toBe("MY LOCAL EDIT\n");
    expect(result.backedUp).toEqual([{ path: dest(), to: moved, what: "folder" }]);
  });

  test("removes a copy still as written, and backs up one edited since", async () => {
    await folder(dest(), "as written\n");
    const wrote = await digest(dest());
    const removed = await apply({
      plan: unlinkPlan("copy", wrote),
      roots,
      fetch,
      env: process.env,
    });
    await expect(lstat(dest())).rejects.toThrow();
    expect(removed.backedUp).toEqual([]);

    await folder(dest(), "MY LOCAL EDIT\n");
    const result = await apply({ plan: unlinkPlan("copy", wrote), roots, fetch, env: process.env });
    await expect(lstat(dest())).rejects.toThrow();
    const moved = result.backedUp[0]?.to ?? "";
    expect(await readFile(join(moved, "SKILL.md"), "utf8")).toBe("MY LOCAL EDIT\n");
  });
});
