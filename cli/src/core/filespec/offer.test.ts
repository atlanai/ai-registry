import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { offerFrom } from "./offer.ts";

let root: string;

test.beforeEach(async ({ tmp }) => {
  root = tmp;
});

describe("offerFrom", () => {
  async function lint(): Promise<string> {
    const skill = join(root, "lint");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), "---\nname: lint\ndescription: Lints.\n---\n");
    return skill;
  }

  test("sends only the files named, never reading or refusing one left out", async () => {
    const skill = await lint();
    await writeFile(join(skill, "notes.md"), "Scratch.\n");
    await writeFile(join(skill, ".env"), "TOKEN=x\n");
    const target = { name: "lint", kind: "skill" as const, version: "1.0.0" };
    const sent = await offerFrom(skill, {
      ...target,
      files: [{ from: "SKILL.md", as: "SKILL.md" }],
    });
    expect(sent.input.files.map((file) => file.path)).toEqual(["SKILL.md"]);
    // Every file, when none are named, refusing the one that may hold credentials.
    await expect(offerFrom(skill, target)).rejects.toThrow("lint/.env may hold credentials");
  });
});
