import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { gitEnv } from "./env.ts";
import { attempts } from "./transport.ts";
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
