import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, vi } from "vitest";
import { registerBuiltinAdapters } from "#adapters/index.ts";
import { ErrorCode } from "#core/errors.ts";
import { commandContext } from "#test/kit/command.ts";
import { ENDPOINT } from "#test/kit/daemon.ts";
import { test } from "#test/kit/fixtures.ts";
import { run } from "./auth.ts";

let scratch: string;
test.beforeEach(({ tmp }) => {
  scratch = tmp;
});

function context(argv: string[], cwd = scratch, printed: string[] = []) {
  return commandContext(argv, { cwd, printed });
}

describe("auth login", () => {
  afterEach(() => vi.unstubAllEnvs());

  test("refuses to store a token while AIREG_TOKEN_<NAME> is set", async () => {
    vi.stubEnv("AIREG_TOKEN_ACME", "synthetic-token");
    vi.stubEnv("AIREG_HOME", "/nonexistent/aireg-home-never-created");
    vi.stubEnv("AIREG_USER_SCOPE", "/nonexistent/registry-home-never-created");
    for (const argv of [
      ["login", "acme"],
      ["login", "acme", "--token-stdin"],
    ]) {
      await expect(run(context(argv))).rejects.toMatchObject({
        code: ErrorCode.Conflict,
        message: "AIREG_TOKEN_ACME is set, so aireg already uses it for acme.",
        hint:
          "Nothing was stored, since commands here would go on using AIREG_TOKEN_ACME. " +
          "To store a sign-in, which background jobs need, unset it and run this again.",
      });
    }
  });

  test("refuses --token-stdin on a terminal, where the token would echo", async () => {
    vi.stubEnv("AIREG_HOME", "/nonexistent/aireg-home-never-created");
    vi.stubEnv("AIREG_USER_SCOPE", "/nonexistent/registry-home-never-created");
    const tty = (value: boolean | undefined) =>
      Object.defineProperty(process.stdin, "isTTY", { value, configurable: true, writable: true });
    const was = process.stdin.isTTY;
    tty(true);
    try {
      await expect(
        run(context(["login", "acme", "--address", ENDPOINT, "--token-stdin"])),
      ).rejects.toMatchObject({
        code: ErrorCode.Usage,
        message: "--token-stdin reads a pipe, not the terminal.",
        hint: "Pipe the token in: `… | aireg auth login acme --token-stdin`.",
      });
    } finally {
      tty(was);
    }
  });

  describe("in a project", () => {
    beforeAll(() => registerBuiltinAdapters());

    async function project(registries: string[], user: string[] = []): Promise<string> {
      const root = scratch;
      const home = join(root, "home");
      await mkdir(join(root, ".registry"), { recursive: true });
      await mkdir(home, { recursive: true });
      await writeFile(
        join(root, ".registry", "manifest.yml"),
        ["registries:", ...registries, ""].join("\n"),
      );
      await writeFile(join(home, "manifest.yml"), ["registries:", ...user, ""].join("\n"));
      vi.stubEnv("AIREG_HOME", join(home, ".aireg"));
      vi.stubEnv("AIREG_USER_SCOPE", home);
      return root;
    }

    test("refuses an --address your user scope declares elsewhere, before any sign-in", async () => {
      const root = await project([], ["  acme: https://two.example.test/org"]);
      const argv = ["login", "acme", "--address", "https://one.example.test/org"];
      await expect(run(context(argv, root))).rejects.toMatchObject({
        code: ErrorCode.Usage,
        message:
          "acme is https://two.example.test/org in your user scope, not https://one.example.test/org.",
      });
    });
  });
});
