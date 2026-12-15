import { mkdir, symlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { describe, expect } from "vitest";
import type { Lock, LockArtifact } from "#core/lock.ts";
import { emptyLock } from "#core/lock.ts";
import type { Action } from "#core/plan/model.ts";
import type { Survey } from "#core/plan/survey.ts";
import { artifactPath, roots } from "#core/store/paths.ts";
import {
  acquired,
  DRIFTED,
  entry,
  installed,
  kitManifest,
  LINT,
  PLAN_OPTIONS,
  SYNCED,
} from "#test/kit/builders/plan.ts";
import { test } from "#test/kit/fixtures.ts";
import { build } from "./build.ts";

describe("build", () => {
  test("never links over the folder of yours a row came from", () => {
    const lock = installed();
    const origin = { target: "claude-code", path: ".claude/skills/lint", step: "onboarding" };
    lock.artifacts.lint = { ...(lock.artifacts.lint as LockArtifact), origin, links: [] };
    const plan = build(kitManifest(), lock, acquired([entry()]), SYNCED, PLAN_OPTIONS);
    expect(plan.actions.filter((action) => action.kind === "link")).toEqual([]);
    expect(plan.warnings).toEqual([]);
    const record = plan.actions.find((action) => action.kind === "record");
    expect(record?.kind === "record" && record.lock.artifacts.lint?.links).toEqual([]);
  });

  test("leaves the links a kept copy shares with a row that goes", () => {
    const lock = installed();
    const lint = lock.artifacts.lint as LockArtifact;
    lock.artifacts.review = {
      ...lint,
      name: "review",
      path: "artifacts/review",
      digest: "sha256:r",
    };
    const survey: Survey = {
      artifacts: { ...DRIFTED.artifacts, review: { ...LINT, digest: "sha256:r" } },
    };
    const plan = build(
      { ...kitManifest(), artifacts: [], registries: {} },
      lock,
      [],
      survey,
      PLAN_OPTIONS,
    );
    const gone = plan.actions.flatMap((a) => (a.kind === "unlink" ? [a.to] : []));
    expect(gone).not.toContain(join(PLAN_OPTIONS.roots.base, ".claude/skills/lint"));
  });

  describe("a lock that points outside what aireg places", () => {
    const hostile = (links: string[], name = "lint", published = "lint"): Lock => {
      const lock = installed();
      const row = lock.artifacts.lint;
      if (row === undefined) throw new Error("fixture");
      lock.artifacts = {
        [name]: {
          ...row,
          name: published,
          links: links.map((path) => ({ target: "claude-code", path, mode: "symlink" as const })),
        },
      };
      return lock;
    };
    const unlinked = (plan: { actions: Action[] }) =>
      plan.actions.flatMap((a) => (a.kind === "unlink" ? [a.to] : []));
    const ESCAPES = [
      "../aws",
      "/home/someone/.ssh",
      ".",
      ".claude",
      ".git",
      ".claude/settings.json",
    ];

    test("never unlinks those paths for an artifact the manifest dropped", () => {
      const plan = build(
        { ...kitManifest(), artifacts: [] },
        hostile([...ESCAPES, ".claude/skills/lint"]),
        acquired([entry()]),
        { artifacts: {} },
        PLAN_OPTIONS,
      );
      expect(unlinked(plan)).toEqual([
        resolve("/work/.claude/skills/lint"),
        artifactPath(PLAN_OPTIONS.roots, "kit", undefined, "skill", "lint", "skills/lint"),
      ]);
      expect(plan.warnings.filter((w) => /Did not remove/.test(w.message))).toHaveLength(
        ESCAPES.length,
      );
    });

    test("never unlinks those paths for an artifact still installed", () => {
      const plan = build(
        kitManifest(),
        hostile(ESCAPES),
        acquired([entry()]),
        SYNCED,
        PLAN_OPTIONS,
      );
      expect(unlinked(plan)).toEqual([]);
    });

    // The checks above are on the path alone; these folders are links on disk.
    // Links to "../.." and "/" are POSIX fixtures.
    test.skipIf(process.platform === "win32")(
      "never unlinks through a target folder that is a symlink",
      async ({ tmp }) => {
        const dir = tmp;
        const project = join(dir, "proj");
        await mkdir(join(project, ".claude"), { recursive: true });
        await mkdir(join(project, ".cursor"), { recursive: true });
        await mkdir(join(dir, "victim"));
        await symlink("../..", join(project, ".claude", "skills"));
        // Cursor is not a target, so nothing this run writes goes there.
        await symlink("/", join(project, ".cursor", "skills"));
        const options = { ...PLAN_OPTIONS, roots: roots("project", project) };
        const plan = build(
          { ...kitManifest(), artifacts: [] },
          hostile([
            "../victim",
            ".claude/skills/victim",
            join(".cursor", "skills", relative("/", join(dir, "victim"))),
            join(dir, "victim"),
          ]),
          acquired([entry()]),
          { artifacts: {} },
          options,
        );
        expect(unlinked(plan)).toEqual([
          artifactPath(options.roots, "kit", undefined, "skill", "lint", "skills/lint"),
        ]);
        const refused = plan.warnings.filter((w) => /Did not remove/.test(w.message));
        expect(refused).toHaveLength(4);
        expect(refused.filter((w) => /is a symlink/.test(w.message))).toHaveLength(2);
      },
    );

    test("never writes a link through a target folder that is a symlink", async ({ tmp }) => {
      const dir = tmp;
      const project = join(dir, "proj");
      await mkdir(join(project, ".claude"), { recursive: true });
      await mkdir(join(dir, "elsewhere"));
      await symlink("../../elsewhere", join(project, ".claude", "skills"));
      const options = { ...PLAN_OPTIONS, roots: roots("project", project) };
      const plan = build(
        kitManifest(),
        emptyLock(),
        acquired([entry()]),
        { artifacts: {} },
        options,
      );
      expect(plan.actions.filter((action) => action.kind === "link")).toEqual([]);
      expect(plan.warnings.map((w) => w.message).join("\n")).toMatch(
        /Did not install lint at \.claude\/skills\/lint: \.claude\/skills is a symlink/,
      );
    });

    test("never removes a copy whose recorded name climbs out of the artifacts tree", () => {
      const plan = build(
        { ...kitManifest(), artifacts: [] },
        hostile([], "kit/lint", "../../../../../../elsewhere"),
        acquired([entry()]),
        { artifacts: {} },
        PLAN_OPTIONS,
      );
      expect(unlinked(plan)).toEqual([]);
    });
  });
});
