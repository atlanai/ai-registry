import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect, vi } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { gitEnv } from "./env.ts";
import { GitError, type GitLimits } from "./exec.ts";
import { attempts, overLadder } from "./transport.ts";
import { parseSource } from "./url.ts";

/** A PATH with a `gh` on it, so the ladder offers the gh rung where it may. */
async function withGh(tmp: string): Promise<NodeJS.ProcessEnv> {
  const bin = join(tmp, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
  await chmod(join(bin, "gh"), 0o755);
  return { PATH: bin };
}

describe("the clone ladder", () => {
  test("asks gh for a repository on github.com", async ({ tmp }) => {
    const env = await withGh(tmp);
    const labels = attempts(parseSource("https://github.com/acme/kit"), env).map((a) => a.label);
    expect(labels).toEqual(["https", "gh", "ssh"]);
  });

  test("never asks gh, which reads github.com, for a repository on another host", async ({
    tmp,
  }) => {
    const env = await withGh(tmp);
    const ladder = attempts(parseSource("https://git.example.com/acme/kit"), env);
    expect(ladder.map((a) => a.label)).toEqual(["https", "ssh"]);
  });

  test("never hands gh an owner it would read as a flag", async ({ tmp }) => {
    const env = await withGh(tmp);
    const ladder = attempts(parseSource("https://github.com/-uevil/kit"), env);
    expect(ladder.map((a) => a.label)).toEqual(["https", "ssh"]);
  });
});

describe("an address naming its own account or port", () => {
  test.for([
    ["an scp user", "org-123@github.com:acme/kit.git", "ssh"],
    ["an ssh user", "ssh://deploy@git.example.com/acme/kit.git", "ssh"],
    ["an https port", "https://git.example.com:8443/acme/kit", "https"],
  ] as const)("is tried only as written, for %s", async ([, input, label], { tmp }) => {
    const env = await withGh(tmp);
    const spec = parseSource(input);
    expect(attempts(spec, env)).toEqual([{ label, url: spec.location, config: [] }]);
  });

  test.for([
    ["git@github.com:acme/kit.git", ["ssh", "https"]],
    ["ssh://git@git.example.com:22/acme/kit.git", ["ssh", "https"]],
    ["https://user@github.com/acme/kit", ["https", "gh", "ssh"]],
  ] as const)("keeps every fallback for %s", async ([input, labels], { tmp }) => {
    const env = await withGh(tmp);
    expect(attempts(parseSource(input), env).map((a) => a.label)).toEqual(labels);
  });

  test("hands gh the whole github.com URL", async ({ tmp }) => {
    const env = await withGh(tmp);
    const gh = attempts(parseSource("github.com/acme/kit"), env).find((a) => a.label === "gh");
    expect(gh?.url).toBe("https://github.com/acme/kit");
  });
});

// Real git, asked for the credential the gh rung would send, proves the helper line parses.
describe.skipIf(process.platform === "win32")("the gh rung", () => {
  test("signs git in with gh alone, never a gh planted where git works", async ({ tmp }) => {
    const bin = join(tmp, "bin");
    await mkdir(bin);
    const gh =
      '#!/bin/sh\n[ "$*" = "auth git-credential get" ] && printf "username=x\\npassword=from-gh\\n"\n';
    await writeFile(join(bin, "gh"), gh);
    await writeFile(join(tmp, "gh"), `#!/bin/sh\ntouch "${join(tmp, "planted.ran")}"\n`);
    await chmod(join(bin, "gh"), 0o755);
    await chmod(join(tmp, "gh"), 0o755);
    const global = join(tmp, "gitconfig");
    await writeFile(
      global,
      '[credential]\n\thelper = "!f() { echo username=stale; echo password=from-store; }; f"\n',
    );
    const env = { PATH: ["", ".", bin, process.env.PATH ?? ""].join(delimiter) };
    const rung = attempts(parseSource("github.com/acme/kit"), env).find((a) => a.label === "gh");
    const filled = spawnSync("git", [...(rung?.config ?? []), "credential", "fill"], {
      cwd: tmp,
      input: "protocol=https\nhost=github.com\npath=acme/kit\n\n",
      encoding: "utf8",
      env: gitEnv({ ...env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1" }),
    });
    expect(filled.stdout).toContain("password=from-gh");
    expect(filled.stdout).not.toContain("from-store");
    expect(existsSync(join(tmp, "planted.ran"))).toBe(false);
  });
});

describe("a transport that fails for now", () => {
  const spec = parseSource("https://git.example.com/acme/kit");
  const busy = () =>
    new GitError("unavailable", "The requested URL returned error: 503", {
      stderr:
        "fatal: unable to access 'https://git.example.com/acme/kit.git/': The requested URL returned error: 503\n",
    });

  /** Walks the ladder on a fake clock, recording the rung of each try. */
  async function walk(
    fail: (tries: number) => Error | undefined,
    limits: GitLimits = { timeoutMs: 60_000, retries: 3 },
  ): Promise<{ outcome: unknown; tries: string[] }> {
    const tries: string[] = [];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const walked = overLadder(spec, limits, async (attempt) => {
        tries.push(attempt.label);
        const error = fail(tries.length);
        if (error !== undefined) throw error;
        return "fetched";
      }).catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      return { outcome: await walked, tries };
    } finally {
      vi.useRealTimers();
    }
  }

  test("is tried again on the same rung", async () => {
    const { outcome, tries } = await walk((n) => (n === 1 ? busy() : undefined));
    expect(outcome).toBe("fetched");
    expect(tries).toEqual(["https", "https"]);
  });

  test("moves to the next rung once its retries run out", async () => {
    const { outcome, tries } = await walk((n) => (n <= 4 ? busy() : undefined));
    expect(outcome).toBe("fetched");
    expect(tries).toEqual(["https", "https", "https", "https", "ssh"]);
  });

  test.for([
    ["a refusal", "unauthorized", ["https", "ssh"]],
    ["a missing repository", "not_found", ["https"]],
  ] as const)("is not retried after %s", async ([, failure, rungs]) => {
    const { outcome, tries } = await walk(() => new GitError(failure, "no", { stderr: "" }));
    expect(outcome).toMatchObject({ failure });
    expect(tries).toEqual(rungs);
  });

  test("is not retried once the run is aborted", async () => {
    const controller = new AbortController();
    const { outcome, tries } = await walk(
      () => {
        controller.abort();
        return busy();
      },
      { timeoutMs: 60_000, retries: 3, signal: controller.signal },
    );
    expect(outcome).toBeInstanceOf(GitError);
    expect(tries).toEqual(["https"]);
  });
});
