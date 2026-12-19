import { existsSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { fileTest as test } from "#test/kit/fixtures.ts";
import { skillBody } from "#test/kit/spec-root.ts";

describe("publish --format markdown", () => {
  test("renders a dry-run preflight report for changed, new, unchanged, empty and invalid artifacts", async ({
    aireg,
    tmp,
    git,
  }) => {
    const registryRoot = join(tmp, "registry");
    const repo = join(tmp, "repo");
    for (const name of ["lint", "format"]) {
      await mkdir(join(repo, "skills", name), { recursive: true });
      await writeFile(
        join(repo, "skills", name, "SKILL.md"),
        skillBody(name, name, `Run ${name}.\n`),
      );
    }

    const init = await aireg(["registry", "init", registryRoot, "--name", "acme", "-y"], {
      cwd: repo,
    });
    expect(init.code, init.stderr).toBe(0);

    // Seed baseline versions into the local registry.
    const seed = await aireg(
      ["publish", "skills/*", "--to", `${registryRoot}/engineering`, "--yes"],
      { cwd: repo },
    );
    expect(seed.code, seed.stderr).toBe(0);

    // Commit baseline in the git repository.
    await git.init(repo);
    const base = await git.commit(repo, "baseline");

    // Empty change set since base -> "No artifacts to publish."
    const empty = await aireg(
      [
        "publish",
        "skills/*",
        "--to",
        `${registryRoot}/engineering`,
        "--dry-run",
        "--changed-since",
        base,
        "--format",
        "markdown",
      ],
      { cwd: repo },
    );
    expect(empty.code, empty.stderr).toBe(0);
    expect(empty.stdout).toContain("## Publish preflight");
    expect(empty.stdout).toContain("No artifacts to publish.");
    expect(empty.stdout).toContain(`changes since \`${base}\``);

    // Add a new skill and edit an existing one on the PR branch; leave `format` untouched.
    await mkdir(join(repo, "skills", "deploy"), { recursive: true });
    await writeFile(
      join(repo, "skills", "deploy", "SKILL.md"),
      skillBody("deploy", "deploy", "Deploy safely.\n"),
    );
    await appendFile(join(repo, "skills", "lint", "SKILL.md"), "Also check formatting.\n");
    await git.commit(repo, "pr changes");

    const preflight = await aireg(
      [
        "publish",
        "skills/*",
        "--to",
        `${registryRoot}/engineering`,
        "--dry-run",
        "--changed-since",
        base,
        "--format",
        "markdown",
      ],
      { cwd: repo },
    );
    expect(preflight.code, preflight.stderr).toBe(0);
    expect(preflight.stdout).toContain("## Publish preflight");
    expect(preflight.stdout).toContain("2 artifacts would be published.");
    expect(preflight.stdout).toContain("| `engineering/deploy` | skill | new | `0.1.0` |");
    expect(preflight.stdout).toContain(
      "| `engineering/lint` | skill | update | `0.1.0` -> `0.1.1` |",
    );
    expect(preflight.stdout).not.toContain("engineering/format");
    // Dry run must not write the new artifact to the registry.
    expect(existsSync(join(registryRoot, "artifacts", "engineering", "skill", "deploy"))).toBe(
      false,
    );

    // Without --changed-since, unchanged `format` appears in the collapsed section.
    const allDry = await aireg(
      [
        "publish",
        "skills/*",
        "--to",
        `${registryRoot}/engineering`,
        "--dry-run",
        "--format",
        "markdown",
      ],
      { cwd: repo },
    );
    expect(allDry.code, allDry.stderr).toBe(0);
    expect(allDry.stdout).toContain("2 artifacts would be published, 1 unchanged.");
    expect(allDry.stdout).toContain("<summary>Unchanged artifacts (1)</summary>");
    expect(allDry.stdout).toContain("- `engineering/format` (skill, `0.1.0`)");

    // Add an invalid skill (missing description): report shows both valid artifacts and the problem, and exits 1.
    await mkdir(join(repo, "skills", "broken"), { recursive: true });
    await writeFile(
      join(repo, "skills", "broken", "SKILL.md"),
      "---\nname: broken\n---\nNo summary.\n",
    );
    await git.commit(repo, "add invalid skill");

    const withProblem = await aireg(
      [
        "publish",
        "skills/*",
        "--to",
        `${registryRoot}/engineering`,
        "--dry-run",
        "--changed-since",
        base,
        "--format",
        "markdown",
      ],
      { cwd: repo },
    );
    expect(withProblem.code).toBe(1);
    expect(withProblem.stdout).toContain("## Publish preflight");
    expect(withProblem.stdout).toContain("2 artifacts would be published, 1 validation problem.");
    expect(withProblem.stdout).toContain("| `engineering/deploy` | skill | new | `0.1.0` |");
    expect(withProblem.stdout).toContain("### Validation problems");
    expect(withProblem.stdout).toContain("`engineering/broken` (skill, `skills/broken`)");
    expect(withProblem.stdout).toContain("description");
    expect(withProblem.stdout).toContain("Fix: Fix it in skills/broken, then publish again.");

    // Live publish with --format markdown outputs a clean summary without text plan noise.
    const live = await aireg(
      [
        "publish",
        "skills/deploy",
        "--to",
        `${registryRoot}/engineering`,
        "--format",
        "markdown",
        "--yes",
      ],
      { cwd: repo },
    );
    expect(live.code, live.stderr).toBe(0);
    expect(live.stdout).toContain("## Publish summary");
    expect(live.stdout).toContain("Published 1 artifact.");
    expect(live.stdout).toContain("| `engineering/deploy` | skill | new | `0.1.0` |");
    expect(live.stdout).not.toContain("✓ Published");
    expect(
      existsSync(join(registryRoot, "artifacts", "engineering", "skill", "deploy", "0.1.0")),
    ).toBe(true);
  });

  test("rejects unknown --format values and combining --format with --json with exit status 2", async ({
    aireg,
    tmp,
  }) => {
    const invalid = await aireg(["publish", "--dry-run", "--format", "invalid"], { cwd: tmp });
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain('--format takes text or markdown, not "invalid".');

    const conflict = await aireg(["publish", "--dry-run", "--format", "markdown", "--json"], {
      cwd: tmp,
    });
    expect(conflict.code).toBe(2);
    const parsed = JSON.parse(conflict.stdout) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe("usage");
    expect(parsed.error.message).toBe("--format and --json cannot be used together.");
  });
});
