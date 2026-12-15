import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import type { Manifest } from "#core/manifest/model.ts";
import { parseManifest } from "#core/manifest/parse.ts";
import { test } from "#test/kit/fixtures.ts";
import { exportsOn } from "./reach.ts";

let base: string;

test.beforeEach(async ({ tmp }) => {
  base = tmp;
  for (const name of ["review", "style"]) {
    await mkdir(join(base, "skills", name), { recursive: true });
    await writeFile(
      join(base, "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${name}.\n---\n`,
    );
  }
  await mkdir(join(base, "agents"), { recursive: true });
  await writeFile(
    join(base, "agents", "reviewer.md"),
    "---\nname: reviewer\ndescription: Reviews.\n---\nReview.\n",
  );
});

function manifestWith(exports: string): Manifest {
  return parseManifest(
    `registries:\n  acme: github.com/acme/agent-registry\nexports:\n${exports}publish:\n  to: acme/engineering\n`,
  );
}

describe("exportsOn", () => {
  test("refuses an export that a tracked link takes outside the project", async ({
    git,
    fileTmp,
  }) => {
    const elsewhere = join(fileTmp, "elsewhere", "evil");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, "SKILL.md"), "---\nname: evil\ndescription: Evil.\n---\n");
    await symlink(elsewhere, join(base, "skills", "evil"));
    await git.init(base);
    await git(base, "add", "skills");
    await expect(exportsOn(manifestWith("  - skills/*\n"), base)).rejects.toMatchObject({
      message: 'Export "skills/*" reaches skills/evil, which is outside this project.',
      code: "invalid",
    });
    await expect(exportsOn(manifestWith("  - skills/evil\n"), base)).rejects.toThrow(
      "which is outside this project.",
    );
    // A link that stays inside the project publishes what it points to.
    await mkdir(join(base, "lib", "inside"), { recursive: true });
    await writeFile(
      join(base, "lib", "inside", "SKILL.md"),
      "---\nname: inside\ndescription: Inside.\n---\n",
    );
    await symlink(join(base, "lib", "inside"), join(base, "skills", "inside"));
    const { found } = await exportsOn(manifestWith("  - skills/inside\n"), base);
    expect([...found.keys()]).toEqual([join(base, "skills", "inside")]);
  });

  test("refuses a glob whose expansion leaves the project", async () => {
    // Its braces climb out as `..` would, spelled so no part of it reads as `..`.
    await expect(exportsOn(manifestWith("  - '{.,.}./*'\n"), base)).rejects.toThrow(
      "which is outside this project.",
    );
  });

  test("publishes only what git tracks inside a folder, and always its entry file", async ({
    git,
  }) => {
    await writeFile(join(base, "skills", "review", "checklist.md"), "Tracked.\n");
    await writeFile(join(base, "skills", "review", "scratch.md"), "Not tracked.\n");
    const manifest = manifestWith("  - skills/review\n  - skills/style\n  - agents/reviewer.md\n");
    const stored = (paths: string[]) => paths.map((path) => ({ from: path, as: path }));
    expect(
      (await exportsOn(manifest, base)).found.get(join(base, "skills", "review"))?.files,
    ).toEqual(stored(["SKILL.md", "checklist.md", "scratch.md"]));
    await git.init(base);
    await git(base, "add", "skills/review/SKILL.md", "skills/review/checklist.md");
    const { found } = await exportsOn(manifest, base);
    expect(found.get(join(base, "skills", "review"))?.files).toEqual(
      stored(["SKILL.md", "checklist.md"]),
    );
    expect(found.get(join(base, "skills", "style"))?.files).toEqual(stored(["SKILL.md"]));
    expect(found.get(join(base, "agents", "reviewer.md"))?.files).toBe(undefined);
  });
});
