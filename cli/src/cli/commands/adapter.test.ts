import { mkdir, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect } from "vitest";
import { registerBuiltinAdapters } from "#adapters/index.ts";
import { ErrorCode } from "#core/errors.ts";
import { commandContext } from "#test/kit/command.ts";
import { homeTest as test } from "#test/kit/fixtures.ts";
import { run } from "./adapter.ts";

beforeAll(() => registerBuiltinAdapters());

describe("adapter install", () => {
  test("asks before installing an adapter it does not trust, and names no trusted one", async ({
    tmp,
  }) => {
    const refused = await run(commandContext(["install", "acme"], { cwd: tmp })).catch(
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({
      code: "usage",
      message: '"acme" is not a trusted adapter.',
      hint: "Pass `--yes` to install an adapter that is not trusted.",
    });
    expect(JSON.stringify(refused)).not.toMatch(/\batlan\b/i);
  });
});

describe("adapter init writes only inside its folder", () => {
  test("refuses with --force a subfolder that is a symlink", async ({ tmp }) => {
    const outside = join(tmp, "outside");
    const dir = join(tmp, "acme");
    await mkdir(outside);
    await mkdir(dir);
    await symlink(outside, join(dir, "src"));
    await expect(
      run(commandContext(["init", "acme", "--dir", dir, "--force"], { cwd: tmp })),
    ).rejects.toMatchObject({
      code: ErrorCode.Invalid,
    });
    expect(await readdir(outside)).toEqual([]);
    expect(await readdir(dir)).toEqual(["src"]);
  });
});
