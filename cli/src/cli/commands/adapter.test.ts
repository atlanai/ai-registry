import { mkdir, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect } from "vitest";
import { registerBuiltinAdapters } from "#adapters/index.ts";
import { ErrorCode } from "#core/errors.ts";
import { commandContext } from "#test/kit/command.ts";
import { homeTest as test } from "#test/kit/fixtures.ts";
import { run } from "./adapter.ts";

// Never the checkout: an init that is not refused would write its package here.
let cwd: string;

beforeAll(() => registerBuiltinAdapters());

test.beforeEach(({ tmp }) => {
  cwd = tmp;
});

function context(argv: string[]) {
  return commandContext(argv, { cwd });
}

async function runJson(argv: string[], at = cwd): Promise<{ data: unknown }> {
  const printed: string[] = [];
  await run(commandContext(argv, { cwd: at, printed }));
  return JSON.parse(printed.join("")) as { data: unknown };
}

describe("adapter command", () => {
  test("asks before installing an adapter it does not trust, and names no trusted one", async () => {
    const refused = await run(context(["install", "acme"])).catch((error: unknown) => error);
    expect(refused).toMatchObject({
      code: "usage",
      message: '"acme" is not a trusted adapter.',
      hint: "Pass `--yes` to install an adapter that is not trusted.",
    });
    expect(JSON.stringify(refused)).not.toMatch(/\batlan\b/i);
  });
});

describe("adapter init writes only inside its folder", () => {
  async function folders(tmp: string): Promise<{ dir: string; outside: string }> {
    const outside = join(tmp, "outside");
    await mkdir(outside);
    return { dir: join(tmp, "acme"), outside };
  }

  test("refuses with --force a subfolder that is a symlink", async ({ tmp }) => {
    const { dir, outside } = await folders(tmp);
    await mkdir(dir);
    await symlink(outside, join(dir, "src"));
    await expect(runJson(["init", "acme", "--dir", dir, "--force"], tmp)).rejects.toMatchObject({
      code: ErrorCode.Invalid,
    });
    expect(await readdir(outside)).toEqual([]);
    expect(await readdir(dir)).toEqual(["src"]);
  });
});
