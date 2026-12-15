import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { type Aireg, type Git, fileTest as test } from "#test/kit/fixtures.ts";

const OSSIE = join(import.meta.dirname, "..", "fixtures", "ossie");
/** Where a project keeps an installed model: no coding agent has a folder for one. */
const INSTALLED = ".registry/artifacts/acme/analytics/semantic_models/retail";

let aireg: Aireg;
let git: Git;
let registry: string;
let project: string;

const model = (version: string, file = "semantic_model.yaml") =>
  join(registry, "artifacts", "analytics", "semantic_model", "retail", version, file);
const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const inRegistry = (args: string[]) => aireg(args, { cwd: registry });

test.beforeAll(async ({ aireg: run, git: gitIn, tmp, project: dir }) => {
  [aireg, git, project] = [run, gitIn, dir];
  registry = join(tmp, "acme");
  await git.init(project);
  // A coding agent is in use here, and still nothing of a model is placed in its folder.
  await mkdir(join(project, ".claude"));
  const init = ["registry", "init", registry, "--name", "acme", "--namespace", "analytics", "-y"];
  expect((await aireg(init, { cwd: tmp })).code).toBe(0);
});

describe("a data team publishes a semantic model once", () => {
  test("refuses a file that is not a semantic model before it enters the registry", async () => {
    const ontology = join(OSSIE, "invalid-flights-ontology.yaml");
    const refused = await inRegistry([
      "semantic_model",
      "new",
      "--from",
      ontology,
      "--name",
      "flights",
      "--namespace",
      "analytics",
    ]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("is not a valid semantic_model");
    expect(refused.stderr).toContain("semantic_model.yaml: `datasets` is required");
    expect(existsSync(join(registry, "artifacts", "analytics", "semantic_model"))).toBe(false);
  });

  test("copies in a model under the kind's file name, whatever the file was called", async () => {
    const copied = await inRegistry([
      "semantic_model",
      "new",
      "--from",
      join(OSSIE, "tpcds_semantic_model.yaml"),
      "--name",
      "retail",
      "--namespace",
      "analytics",
    ]);
    expect(copied.code, copied.stderr).toBe(0);
    expect(await readFile(model("0.1.0"), "utf8")).toBe(
      await readFile(join(OSSIE, "tpcds_semantic_model.yaml"), "utf8"),
    );
  });

  test("indexes it with the model only in its file, under the registry's slug", async () => {
    const indexed = await inRegistry(["registry", "index"]);
    expect(indexed.code, indexed.stderr).toBe(0);
    expect(indexed.stdout).toContain("analytics/semantic_model/retail  0.1.0");
    const envelope = await json(model("0.1.0", "artifact.json"));
    expect(envelope.kind).toBe("semantic_model");
    expect(envelope.spec).toEqual({
      name: "retail",
      description: "TPC-DS retail semantic model for sales and customer analytics",
    });
    expect(envelope.metadata.description).toBe(envelope.spec.description);
    expect((await inRegistry(["registry", "validate"])).code).toBe(0);
    await git.init(registry);
    await git.commit(registry, "release retail 0.1.0");
  });
});

describe("a project installs the model", () => {
  test("keeps the file in the project and links it into no coding agent", async () => {
    expect((await aireg(["registry", "add", registry, "--as", "acme"])).code).toBe(0);
    const added = await aireg(["add", "acme/analytics/semantic_model/retail@0.1.0", "-y"]);
    expect(added.code, added.stderr).toBe(0);
    expect(added.stdout).toContain("Installed retail.");
    expect(added.stdout).toContain(INSTALLED);
    expect(added.stderr).not.toContain("installed into no target");
    expect(await readFile(join(project, INSTALLED, "semantic_model.yaml"), "utf8")).toBe(
      await readFile(model("0.1.0"), "utf8"),
    );
    expect(existsSync(join(project, ".claude", "semantic_models"))).toBe(false);
    const lock = await readFile(join(project, ".registry", "manifest.lock.yml"), "utf8");
    expect(lock).toContain("kind: semantic_model");
    expect(lock).toContain("version: 0.1.0");
  });

  test("refuses to publish an edited copy that is no longer a semantic model", async () => {
    const installed = join(project, INSTALLED, "semantic_model.yaml");
    const before = await readFile(installed, "utf8");
    // No `datasets`: sent as it is, the registry could index nothing until it was removed.
    await writeFile(installed, 'version: "0.2.0.dev0"\nname: m\nai_context: { threshold: 0.85 }\n');
    const refused = await aireg(["publish", "-y"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("would not pass `aireg registry validate`");
    expect(refused.stderr).toContain("semantic_model.yaml: `datasets` is required");
    expect((await inRegistry(["registry", "validate"])).code).toBe(0);
    await writeFile(installed, before);
  });

  test("removes the file and its lockfile row", async () => {
    const removed = await aireg(["remove", "retail", "-y"]);
    expect(removed.code, removed.stderr).toBe(0);
    expect(removed.stdout).toContain("Removed retail.");
    expect(existsSync(join(project, INSTALLED))).toBe(false);
  });
});
