import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { parse } from "yaml";
import { registry } from "#test/kit/builders/registry.ts";
import { type Aireg, test as base } from "#test/kit/fixtures.ts";
import { lockPath, writeManifestIn } from "#test/kit/scope.ts";

/** A namespace per status: newest version in that status beside an active one, plus `only`. */
async function publish(root: string): Promise<void> {
  const built = registry(root, { name: "acme", slug: "acme" });
  built
    .skill("dep/lint@1.0.0")
    .skill("dep/lint@1.1.0")
    .status("dep/lint@1.1.0", "deprecated", "use fmt");
  built.skill("dep/only@1.0.0").status("dep/only@1.0.0", "deprecated", "use fmt");
  for (const [namespace, status] of [
    ["drf", "draft"],
    ["pen", "pending_review"],
    ["blk", "blocked"],
  ] as const) {
    built.skill(`${namespace}/lint@1.0.0`).skill(`${namespace}/lint@1.1.0`);
    built.status(`${namespace}/lint@1.1.0`, status, "not yet");
    built.skill(`${namespace}/only@1.0.0`).status(`${namespace}/only@1.0.0`, status, "not yet");
  }
  await built.write();
}

const test = base
  // Read by every test and changed by none, so it is written once.
  .extend("market", { scope: "file" }, async ({ fileTmp }) => {
    const market = join(fileTmp, "market");
    await publish(market);
    return market;
  })
  .extend("added", async ({ aireg, market, project }) => {
    await declare(project, market);
    return aireg;
  });

/** What `init --for claude` and `registry add <market> --as acme` write, without running either. */
const declare = (project: string, market: string) =>
  writeManifestIn(
    project,
    `targets:\n  - claude\nregistries:\n  acme: ${JSON.stringify(market)}\nartifacts: []\n`,
  );

async function versions(project: string): Promise<Record<string, string | undefined>> {
  const lock = parse(await readFile(lockPath(project), "utf8")) as {
    artifacts: Record<string, { version?: string }>;
  };
  return Object.fromEntries(
    Object.entries(lock.artifacts).map(([name, row]) => [name, row.version]),
  );
}

const add = (aireg: Aireg, address: string) => aireg(["add", address, "-y"]);

describe("a deprecated version", () => {
  test("is not latest beside an active version, and installs alone with a warning", async ({
    added,
    project,
  }) => {
    const ran = await add(added, "acme/dep");
    expect(ran.code, ran.stderr).toBe(0);
    expect(ran.stderr).toContain("dep/only 1.0.0 is deprecated (use fmt).");
    expect(ran.stderr).not.toContain("dep/lint");
    expect(await versions(project)).toEqual({ "dep/lint": "1.0.0", "dep/only": "1.0.0" });
    // Said once, when it lands: a run that leaves it as it is says nothing more.
    const again = await added(["install"]);
    expect(again.stderr).not.toContain("deprecated");
  });
});

describe("an unreleased version", () => {
  test.for([
    ["draft", "drf", "is a draft"],
    ["pending_review", "pen", "is pending review"],
  ] as const)(
    "in %s is never latest, installs only pinned, and is left out of its namespace",
    async ([, namespace, words], { added, aireg, project }) => {
      const only = await add(added, `acme/${namespace}/skill/only`);
      expect(only.code).toBe(1);
      expect(only.stderr).toContain(
        `${namespace}/only 1.0.0 ${words} (not yet), so nothing was installed.`,
      );
      const pinned = await add(added, `acme/${namespace}/skill/lint@1.1.0`);
      expect(pinned.code, pinned.stderr).toBe(0);
      expect(pinned.stderr).toContain(
        `${namespace}/lint 1.1.0 ${words} (not yet), and installs only because it is pinned.`,
      );
      expect(await versions(project)).toEqual({ lint: "1.1.0" });

      expect((await aireg(["remove", "--all", "-y"])).code).toBe(0);
      const whole = await add(added, `acme/${namespace}`);
      expect(whole.code, whole.stderr).toBe(0);
      expect(await versions(project)).toEqual({ [`${namespace}/lint`]: "1.0.0" });
    },
  );

  test("blocked is never latest, and is left out of its namespace", async ({ added, project }) => {
    const ran = await add(added, "acme/blk");
    expect(ran.code, ran.stderr).toBe(0);
    expect(await versions(project)).toEqual({ "blk/lint": "1.0.0" });
  });
});
