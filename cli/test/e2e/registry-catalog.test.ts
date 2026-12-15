import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { registry } from "#test/kit/builders/registry.ts";
import { fileTest as test } from "#test/kit/fixtures.ts";

let root: string;

test.beforeAll(({ tmp }) => {
  root = tmp;
});

describe("keeping the catalog honest", () => {
  const catalog = () => join(root, "catalog");
  const demo = (...rest: string[]) => join(catalog(), "artifacts", "eng", "skill", "demo", ...rest);
  test.beforeAll(async ({ aireg }) => {
    const init = ["registry", "init", catalog(), "--name", "catalog", "--namespace", "eng", "-y"];
    expect((await aireg(init)).code).toBe(0);
    const eng = join(catalog(), "artifacts", "eng");
    expect((await aireg(["skill", "new", "demo"], { cwd: eng })).code).toBe(0);
    await writeFile(demo("0.1.0", "SKILL.md"), "---\nname: demo\ndescription: Demo.\n---\n");
    expect((await aireg(["skill", "bump", "demo", "minor"], { cwd: eng })).code).toBe(0);
    expect((await aireg(["registry", "index"], { cwd: catalog() })).code).toBe(0);
  });

  test("refuses a base that git would read as an option", async ({ aireg }) => {
    const planted = join(root, "planted.txt");
    const ran = await aireg(["registry", "validate", `--base=--output=${planted}`], {
      cwd: catalog(),
    });
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toMatch(/--base takes a git ref/);
    expect(existsSync(planted)).toBe(false);
  });

  test("refuses, against its base, a change that deletes a released artifact", async ({
    aireg,
    git,
  }) => {
    await git(catalog(), "init", "-q", "-b", "main");
    await git.commit(catalog(), "release");
    await git(catalog(), "checkout", "-q", "-b", "drop");
    await git(catalog(), "rm", "-rq", "artifacts/eng/skill/demo");
    // Indexing drops the row, so only the base can tell a release went missing.
    expect((await aireg(["registry", "index"], { cwd: catalog() })).code).toBe(0);
    const dropped = await aireg(["registry", "validate", "--base", "main"], { cwd: catalog() });
    expect(dropped.code).toBe(1);
    expect(dropped.stdout).toMatch(/is missing, but 0\.1\.0 was released/);
    expect(dropped.stdout).toMatch(
      /fix: git checkout main -- artifacts\/eng\/skill\/demo; to withdraw a release, set "yanked": true in its versions\.json instead/,
    );
  });
});

describe("a change that edits a released version", () => {
  test("names the commands that move the edit into a new version, and they work as printed", async ({
    aireg,
    git,
  }) => {
    const reg = join(root, "edited");
    const init = ["registry", "init", reg, "--name", "edited", "--namespace", "eng", "-y"];
    expect((await aireg(init)).code).toBe(0);
    const eng = join(reg, "artifacts", "eng");
    const skill = (version: string) => join(eng, "skill", "lint", version, "SKILL.md");
    expect((await aireg(["skill", "new", "lint"], { cwd: eng })).code).toBe(0);
    await writeFile(skill("0.1.0"), "---\nname: lint\ndescription: Lint.\n---\n");
    expect((await aireg(["registry", "index"], { cwd: reg })).code).toBe(0);
    await git(reg, "init", "-q", "-b", "main");
    await git.commit(reg, "release");
    await git(reg, "checkout", "-q", "-b", "stricter");
    await writeFile(skill("0.1.0"), "---\nname: lint\ndescription: Lint, stricter.\n---\n");
    await git.commit(reg, "edit the release");

    const checked = await aireg(["registry", "validate", "--base", "main"], { cwd: reg });
    expect(checked.code).toBe(1);
    expect(checked.stdout).toContain("changed since 0.1.0 was released");
    const fix =
      "aireg skill bump lint --namespace eng && git checkout main -- artifacts/eng/skill/lint/0.1.0 && aireg registry index";
    expect(checked.stdout).toContain(`fix: ${fix}`);
    for (const command of fix.split(" && ")) {
      const [program, ...args] = command.split(" ");
      if (program === "git") {
        await git(reg, ...args);
        continue;
      }
      expect((await aireg(args, { cwd: reg })).code).toBe(0);
    }

    const fixed = await aireg(["registry", "validate", "--base", "main"], { cwd: reg });
    expect(fixed.code, fixed.stdout).toBe(0);
    expect(await readFile(skill("0.1.1"), "utf8")).toContain("stricter");
    expect(await readFile(skill("0.1.0"), "utf8")).not.toContain("stricter");
  });
});

describe("a registry with one artifact that fails to load", () => {
  test("lists the rest and names the one it skipped, but refuses to install it", async ({
    aireg,
  }) => {
    const dir = join(root, "mixed");
    await registry(dir).skill("notes/lint@1.0.0").skill("notes/quiet@0.1.0").write();
    const envelope = join(dir, "artifacts", "notes", "skill", "quiet", "0.1.0", "artifact.json");
    const document = JSON.parse(await readFile(envelope, "utf8"));
    document.files.push({ ...document.files[0], path: ".git/HEAD" });
    await writeFile(envelope, JSON.stringify(document));
    const skipped =
      'Skipped "notes/skill/quiet": `files[1]` in artifacts/notes/skill/quiet/0.1.0/artifact.json names ".git/HEAD", which is not a path inside the artifact.';

    expect((await aireg(["registry", "add", dir, "--as", "mixed", "-g"])).code).toBe(0);
    const shown = await aireg(["registry", "show", "mixed", "-g"]);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toContain("notes/lint");
    expect(shown.stderr).toContain(skipped);
    const found = await aireg(["search", "lint", "-g"]);
    expect(found.code, found.stderr).toBe(0);
    expect(found.stdout).toContain("notes/lint");

    const added = await aireg(["add", "mixed/notes/quiet", "-g", "-y", "--no-auto-update"]);
    expect(added.code).toBe(1);
    expect(added.stderr).toContain('names ".git/HEAD", which is not a path inside the artifact.');
  });
});
