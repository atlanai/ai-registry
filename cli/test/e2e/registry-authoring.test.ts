import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { fileTest as test } from "#test/kit/fixtures.ts";

let root: string;

test.beforeAll(({ tmp }) => {
  root = tmp;
});

describe("authoring versions in a registry", () => {
  const authored = () => join(root, "authored");
  const eng = () => join(authored(), "artifacts", "eng");
  const ship = (...rest: string[]) => join(eng(), "skill", "ship", ...rest);
  const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));

  test("keeps latest on the highest version when a lower one is indexed after it", async ({
    aireg,
  }) => {
    const init = ["registry", "init", authored(), "--name", "authored", "--namespace", "eng"];
    expect((await aireg([...init, "-y"], { cwd: root })).code).toBe(0);
    expect((await aireg(["skill", "new", "ship"], { cwd: eng() })).code).toBe(0);
    await writeFile(ship("0.1.0", "SKILL.md"), "---\nname: ship\ndescription: Ship it.\n---\n");
    expect((await aireg(["skill", "bump", "ship", "major"], { cwd: eng() })).code).toBe(0);
    expect((await aireg(["registry", "index"], { cwd: authored() })).code).toBe(0);

    expect((await aireg(["skill", "bump", "ship", "0.1.1"], { cwd: eng() })).code).toBe(0);
    expect((await aireg(["registry", "index"], { cwd: authored() })).code).toBe(0);
    expect((await json(ship("versions.json"))).latest).toBe("1.0.0");
    expect((await json(join(authored(), "index.json"))).entries[0].latest).toBe("1.0.0");

    const versions = await json(ship("versions.json"));
    for (const row of versions.versions) row.status = "deprecated";
    await writeFile(ship("versions.json"), `${JSON.stringify(versions, null, 2)}\n`);
    const indexed = await aireg(["registry", "index"], { cwd: authored() });
    expect(indexed.stdout).toContain("Updated index.json. No new versions.");
  });

  test("refuses a name that climbs out or that Windows reserves, from new, bump, validate and index", async ({
    aireg,
  }) => {
    const climbing = await aireg(["skill", "bump", "../../ship"], { cwd: eng() });
    expect(climbing.code).toBe(2);
    expect(climbing.stderr).toContain("is not a valid artifact name");

    const refused = await aireg(["skill", "new", "con"], { cwd: eng() });
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('"con" is a device name on Windows.');

    const made = join(eng(), "skill", "lpt9", "0.1.0");
    await mkdir(made, { recursive: true });
    await writeFile(join(made, "SKILL.md"), "---\nname: lpt9\ndescription: Print.\n---\n");
    for (const action of ["validate", "index"]) {
      const ran = await aireg(["registry", action], { cwd: authored() });
      expect(ran.code, action).toBe(1);
      expect(ran.stdout + ran.stderr, action).toContain('"lpt9" is a device name on Windows');
    }
    await rm(join(eng(), "skill", "lpt9"), { recursive: true });
  });
});
