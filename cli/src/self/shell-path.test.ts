import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test as base } from "#test/kit/fixtures.ts";
import { addToPath, onPathIn, removeFromPath } from "./shell-path.ts";

/** The kit home matters: aireg's default folder comes from os.homedir(), not env.HOME. */
const test = base.extend("shell", ({ home }) => {
  const tmp = home.dir;
  const env = (shell: string, more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    HOME: tmp,
    SHELL: `/bin/${shell}`,
    PATH: "/usr/bin:/bin",
    ...more,
  });
  const read = (name: string) => readFile(join(tmp, name), "utf8");
  return { dir: tmp, env, read, line: '. "$HOME/.aireg/env"' };
});

// Shell startup files are the macOS and Linux mechanism; windows-path.test.ts covers Windows.
const unix = describe.skipIf(process.platform === "win32");

unix("the PATH line in shell startup files", () => {
  test("is found in every file it went into, and removed leaving the rest as written", async ({
    shell,
  }) => {
    await writeFile(join(shell.dir, ".profile"), "export EDITOR=vi\n");
    await writeFile(join(shell.dir, ".bashrc"), "alias ll='ls -l'\n");
    const env = shell.env("fish");
    await addToPath(env);
    const fish = join(shell.dir, ".config", "fish", "conf.d", "aireg.fish");

    expect((await onPathIn(env)).sort()).toEqual(
      [join(shell.dir, ".bashrc"), join(shell.dir, ".profile"), fish].sort(),
    );

    const removal = await removeFromPath(env);
    expect(removal.failed).toEqual([]);
    expect(await onPathIn(env)).toEqual([]);
    expect(await shell.read(".profile")).toBe("export EDITOR=vi\n");
    expect(await shell.read(".bashrc")).toBe("alias ll='ls -l'\n");
    expect(existsSync(fish)).toBe(false);
  });

  test("is never written for an aireg folder a startup file cannot quote", async ({ shell }) => {
    const quoted = shell.env("sh", { AIREG_HOME: join(shell.dir, 'it"s') });
    await expect(addToPath(quoted)).rejects.toThrow(/cannot be written into a shell startup file/);
  });
});
