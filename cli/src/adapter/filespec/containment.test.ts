import { rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { skillBody, writeSpecRoot } from "#test/kit/spec-root.ts";
import { SpecError } from "./documents.ts";
import { openFolderRegistry } from "./folder.ts";

let home: string;
let root: string;
const id = "artifacts/demo/skill/sample/1.0.0";
const body = skillBody("sample");

const refused = expect.objectContaining({ name: "SpecError", missing: false });

test.beforeEach(async ({ tmp }) => {
  home = tmp;
  root = join(home, "registry");
  await writeSpecRoot(root, [
    {
      namespace: "demo",
      kind: "skill",
      name: "sample",
      versions: [{ version: "1.0.0", files: { "SKILL.md": body } }],
    },
  ]);
  await writeFile(join(home, "sentinel"), body);
});

async function redirect(from: string, to: string): Promise<void> {
  await rename(from, to);
  await symlink(to, from);
}

describe("file spec containment", () => {
  test.each([
    "../../../../../../sentinel",
    "/absolute",
    "C:/absolute",
    "..\\sentinel",
    "safe/../sentinel",
    "bad\u0000path",
  ])("refuses a file locator %j that leaves the registry", async (path) => {
    const files = openFolderRegistry();
    const artifact = (await files.resolve(root, [])).artifacts[0]!;
    await expect(
      files.fetch(artifact, { ...artifact.files[0]!, locator: path }),
    ).rejects.toBeInstanceOf(SpecError);
  });

  test.each<[string, (files: ReturnType<typeof openFolderRegistry>) => Promise<unknown>]>([
    [
      "metadata file",
      async (files) => {
        await redirect(join(root, "index.json"), join(home, "index.json"));
        return files.resolve(root, []);
      },
    ],
    [
      "content file",
      async (files) => {
        const artifact = (await files.resolve(root, [])).artifacts[0]!;
        await rm(join(root, id, "SKILL.md"));
        await symlink(join(home, "sentinel"), join(root, id, "SKILL.md"));
        return files.fetch(artifact, artifact.files[0]!);
      },
    ],
    [
      "version folder",
      async (files) => {
        const artifact = (await files.resolve(root, [])).artifacts[0]!;
        await redirect(join(root, id), join(home, "version"));
        return files.localRoot(artifact);
      },
    ],
    [
      "registry root",
      async (files) => {
        await redirect(root, join(home, "redirected-root"));
        return files.resolve(root, []);
      },
    ],
  ])("refuses a symlinked %s", async (_, read) => {
    await expect(read(openFolderRegistry())).rejects.toEqual(refused);
  });
});
