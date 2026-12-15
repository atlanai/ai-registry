import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { offerFrom } from "#core/filespec/offer.ts";
import { test } from "#test/kit/fixtures.ts";
import { commitAndPush, type Published, plan } from "./target.ts";
import type { Work } from "./work.ts";

let root: string;

test.beforeEach(async ({ tmp }) => {
  root = tmp;
});

describe("plan with an export's version", () => {
  async function exported(version: string): Promise<{ work: Work; digests: string[] }> {
    const path = join(root, "lint");
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "SKILL.md"), "---\nname: lint\ndescription: Lints code.\n---\n");
    const work: Work = {
      name: "lint",
      kind: "skill",
      path,
      description: undefined,
      home: undefined,
      row: undefined,
      base: undefined,
      exported: { path: "lint", version, dependsOn: [], publish: undefined },
    };
    const { digests } = await offerFrom(path, { name: "lint", kind: "skill", version });
    return { work, digests };
  }

  const holding = (latest: string[], older: string[] = ["sha256:other"]) =>
    ({
      alias: "acme",
      source: {
        adapter: { id: "probe", capabilities: {} },
        handle: {
          resolve: async (wants: { version?: string }[]) => ({
            artifacts: wants.some((want) => want.version === "0.9.0")
              ? [
                  {
                    id: "lint",
                    kind: "skill",
                    envelope: {
                      metadata: { version: "0.9.0" },
                      files: older.map((digest) => ({ path: "SKILL.md", digest })),
                    },
                  },
                ]
              : [],
            withheld: wants.some((want) => want.version === "0.8.0")
              ? [
                  {
                    name: "lint",
                    namespace: "eng",
                    kind: "skill",
                    version: "0.8.0",
                    status: "blocked",
                    reason: "leaks tokens",
                  },
                ]
              : [],
          }),
        },
      },
      latest: new Map([["eng/skill/lint", { id: "lint", version: "1.0.0", digests: latest }]]),
      withheld: new Map(),
    }) as unknown as Published;

  test("refuses that version when the registry holds it with other files", async () => {
    const { work } = await exported("0.9.0");
    await expect(
      plan({ work, published: holding(["sha256:newer"]), namespace: "eng", bump: "patch" }),
    ).rejects.toMatchObject({ message: "eng/lint@0.9.0 is already published.", code: "conflict" });
  });
});

describe("commitAndPush", () => {
  test("commits in the folder named, quoting what a shell would read differently", () => {
    expect(commitAndPush("add triage 0.1.0")).toBe(
      'git add . && git commit -m "add triage 0.1.0" && git push',
    );
    expect(commitAndPush("fix $HOME's `id`", "../my registry")).toBe(
      `cd "../my registry" && git add . && git commit -m 'fix $HOME'\\''s \`id\`' && git push`,
    );
  });
});
