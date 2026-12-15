import { spawnSync } from "node:child_process";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import type { CommandContext } from "#cli/commands/command.ts";
import { openInstance } from "#cli/ui/instance.ts";
import { UI_RUNTIME_DIR } from "#core/product.ts";
import { toolHome } from "#core/store/paths.ts";
import { homeTest as test } from "#test/kit/fixtures.ts";

const options = (cwd: string) => ({ context: { cwd } as CommandContext, assets: {} });

async function runtimeFiles(): Promise<string[]> {
  const folder = join(toolHome(), UI_RUNTIME_DIR);
  return (await readdir(folder).catch(() => []))
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(folder, name));
}

test("simultaneous launches share one server and only its owner closes it", async ({ project }) => {
  const instances = await Promise.all([
    openInstance(options(project)),
    openInstance(options(project)),
  ]);
  try {
    expect(instances[0]?.port).toBe(instances[1]?.port);
    // Compare as a boolean so an assertion failure cannot print launch credentials.
    expect(instances[0]?.url === instances[1]?.url).toBe(true);
    expect(instances.filter((instance) => instance.close !== undefined)).toHaveLength(1);
    const reopened = await openInstance(options(project));
    expect(reopened.close).toBeUndefined();
    await expect(
      openInstance({ ...options(project), port: reopened.port === 65535 ? 65534 : 65535 }),
    ).rejects.toThrow("already running");
  } finally {
    await Promise.all(instances.map((instance) => instance.close?.()));
  }
  expect(await runtimeFiles()).toEqual([]);
  const restarted = await openInstance(options(project));
  expect(restarted.close).toBeDefined();
  await restarted.close?.();
});

test.skipIf(process.platform === "win32")(
  "keeps its runtime file to you alone",
  async ({ project }) => {
    const instance = await openInstance(options(project));
    try {
      const [file] = await runtimeFiles();
      expect((await stat(file ?? "")).mode & 0o777).toBe(0o600);
      expect((await stat(join(toolHome(), UI_RUNTIME_DIR))).mode & 0o777).toBe(0o700);
    } finally {
      await instance.close?.();
    }
  },
);

test("replaces a runtime file whose server is gone", async ({ project }) => {
  const first = await openInstance(options(project));
  const [file] = await runtimeFiles();
  const left = await readFile(file ?? "", "utf8");
  await first.close?.();
  // A crash leaves the file behind; its port no longer answers with that token.
  await writeFile(file ?? "", left, { mode: 0o600 });
  const fresh = await openInstance(options(project));
  try {
    expect(fresh.close).toBeDefined();
    expect(fresh.url.endsWith(JSON.parse(left).token)).toBe(false);
  } finally {
    await fresh.close?.();
  }
});

test("takes over a discovery lock its holder left behind", async ({ project }) => {
  const first = await openInstance(options(project));
  const [file] = await runtimeFiles();
  await first.close?.();
  // A pid that has exited, as a launch killed while it held the lock leaves.
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  await writeFile(`${file}.lock`, `${gone} left-behind`, { mode: 0o600 });
  const instance = await openInstance(options(project));
  try {
    expect(instance.close).toBeDefined();
  } finally {
    await instance.close?.();
  }
  expect(
    (await readdir(join(toolHome(), UI_RUNTIME_DIR))).filter((n) => n.includes(".lock")),
  ).toEqual([]);
});
