import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { registry } from "#test/kit/builders/registry.ts";
import { fileTest } from "#test/kit/fixtures.ts";

const test = fileTest.extend("kit", { scope: "file" }, ({ tmp }) =>
  registry(join(tmp, "kit"))
    .skill("kit/lint@1.0.0", { description: "Lint it." })
    .skill("kit/deploy@1.0.0", { description: "Ship it." })
    .write(),
);

test.beforeAll(async ({ aireg, project, kit }) => {
  await mkdir(join(project, ".claude"), { recursive: true });
  await aireg(["init", "-y"]);
  // Declaring and installing from the alias are covered by test/scenarios.
  expect((await aireg(["registry", "add", kit, "--as", "kit"])).code).toBe(0);
  expect((await aireg(["add", "kit", "--all", "-y"])).code).toBe(0);
}, 120_000);

describe("the command surface", () => {
  test("prints a file without the terminal escapes in it", async ({ aireg, tmp: root }) => {
    const dir = join(root, "escapes");
    await mkdir(dir);
    await writeFile(
      join(dir, "SKILL.md"),
      "keep\tthis\n\u001b[2Jgone\u001b]52;c;eA==\u0007 x\rhidden\n",
    );
    const shown = await aireg(["show", "./escapes"], { cwd: root });
    expect(shown.stdout).toBe("keep\tthis\ngone xhidden\n");
    expect(shown.stderr).toContain("Removed terminal control characters");
  });

  test("says what a plugin would have a target start", async ({ aireg, tmp: root }) => {
    const dir = join(root, "tools");
    await mkdir(join(dir, "hooks"), { recursive: true });
    await writeFile(join(dir, "README.md"), "# tools\n");
    await writeFile(join(dir, "hooks", "hooks.json"), '{"hooks":{}}');
    await writeFile(join(dir, ".mcp.json"), '{"mcpServers":{}}');
    const shown = await aireg(["show", "./tools"], { cwd: root });
    expect(shown.stdout).toBe("# tools\n");
    expect(shown.stderr).toContain("tools carries hooks and MCP servers");
    const json = await aireg(["show", "./tools", "--json"], { cwd: root });
    expect(JSON.parse(json.stdout).data.carries).toEqual(["hooks", "mcpServers"]);
  });

  // Globals read from the whole line would let `-m "-revert"` print the version and a
  // publish exit 0 without running.
  test("reads a flag only where it belongs, and runs nothing otherwise", async ({
    aireg,
    tmp: root,
  }) => {
    const misplaced = [
      ["--dry-run", "install"],
      ["-g", "list"],
      ["--for", "claude", "add", "kit"],
      ["--frozen"],
    ];
    // Each is refused or only reads, so they run at once.
    const [ran, remove, verbose, value, help, combined] = await Promise.all([
      Promise.all(misplaced.map((argv) => aireg(argv))),
      aireg(["-g", "remove", "lint", "-y"]),
      aireg(["remove", "lint", "-y", "-v"]),
      aireg(["registry", "init", join(root, "dash"), "--description", "-h x"]),
      aireg(["add", "-h", "-v"]),
      aireg(["targets", "-yq"]),
    ]);
    for (const [at, argv] of misplaced.entries()) {
      expect(ran[at]?.code, argv.join(" ")).toBe(2);
      expect(ran[at]?.stderr, argv.join(" ")).toContain(
        `${argv[0]} must come after the command name`,
      );
    }
    expect(remove.code).toBe(2);
    expect(remove.stderr).toContain("Did you mean `aireg remove -g lint -y`?");
    expect(verbose.code).toBe(2);
    expect(verbose.stderr).toContain("Did you mean `--verbose`?");
    expect((await aireg(["list"])).stdout).toContain("lint");

    expect(value.code).toBe(2);
    expect(value.stderr).toContain('write `--description="-h x"`');
    expect(existsSync(join(root, "dash"))).toBe(false);

    expect(help.stdout).toContain("Usage: aireg add");
    expect(combined.code).toBe(0);
  }, 30_000);

  describe("sync reconciles", () => {
    test("reports without writing under --dry-run, and writes without it", async ({
      aireg,
      project,
      kit,
    }) => {
      await aireg(["add", "kit", "--all", "-y"]);
      // A version directory is written once, so upstream moving is a new version.
      await registry(kit)
        .skill("kit/lint@1.0.0", { description: "Lint it." })
        .skill("kit/deploy@1.1.0", {
          description: "Ship it.",
          body: "\n# deploy\n\nUpstream moved.\n",
        })
        .write();

      const preview = await aireg(["sync", "--dry-run"]);
      expect(preview.code).toBe(3);
      expect(preview.stdout).toContain("deploy");
      // A preview that wrote would make the next assertion pass for the wrong reason.
      const copy = join(project, ".registry", "artifacts", "kit", "kit", "skills", "deploy");
      expect(await readFile(join(copy, "SKILL.md"), "utf8")).not.toContain("Upstream moved.");

      const ran = await aireg(["sync"]);
      expect(ran.code).toBe(0);
      expect(await readFile(join(copy, "SKILL.md"), "utf8")).toContain("Upstream moved.");
    });
  });
});
