import { afterEach, describe, expect, vi } from "vitest";
import { ErrorCode } from "#core/errors.ts";
import { commandContext } from "#test/kit/command.ts";
import { ENDPOINT } from "#test/kit/daemon.ts";
import { test } from "#test/kit/fixtures.ts";
import { run } from "./auth.ts";

let scratch: string;
test.beforeEach(({ tmp }) => {
  scratch = tmp;
});

function context(argv: string[]) {
  return commandContext(argv, { cwd: scratch });
}

describe("auth login", () => {
  afterEach(() => vi.unstubAllEnvs());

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
});
