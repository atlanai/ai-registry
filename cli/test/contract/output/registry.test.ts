import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { outputContract } from "./kit.ts";

describe("registry --json", () => {
  const contract = outputContract("registry");

  const ACME = fileURLToPath(new URL("../../../../examples/acme-registry", import.meta.url));
  const SKILLS = fileURLToPath(new URL("../../../../examples/aireg", import.meta.url));

  test("each registry action prints data its schema describes", async ({ aireg, tmp }) => {
    const own = join(tmp, "own");
    const init = ["registry", "init", own, "--name", "own", "--namespace", "eng", "-y"];
    expect(await contract.violations(aireg, init, "init")).toBe("");
    expect(await contract.violations(aireg, ["registry", "index", own], "index")).toBe("");
    expect(await contract.violations(aireg, ["registry", "validate", ACME], "validate")).toBe("");

    const add = ["registry", "add", ACME, "--as", "acme"];
    expect(await contract.violations(aireg, add, "add")).toBe("");
    expect(await contract.violations(aireg, ["registry", "list"], "list")).toBe("");
    expect(await contract.violations(aireg, ["registry", "show", "acme"], "show")).toBe("");
    // A folder of skills is not a registry, so its show names the layout it was read as.
    expect(await contract.violations(aireg, ["registry", "show", SKILLS], "show")).toBe("");
    expect(await contract.violations(aireg, ["registry", "remove", "acme"], "remove")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("search --json", () => {
  const contract = outputContract("search");

  const ACME = fileURLToPath(new URL("../../../../examples/acme-registry", import.meta.url));

  test("search prints matches its schema describes", async ({ aireg }) => {
    expect((await aireg(["registry", "add", ACME, "--as", "acme"])).code).toBe(0);
    expect(await contract.violations(aireg, ["search", "review"], "search")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("show --json", () => {
  const contract = outputContract("show");

  const ACME = fileURLToPath(new URL("../../../../examples/acme-registry", import.meta.url));

  test("show prints an artifact and a folder as its schema describes", async ({ aireg }) => {
    expect((await aireg(["registry", "add", ACME, "--as", "acme"])).code).toBe(0);
    const artifact = ["show", "acme/engineering/pr-review"];
    expect(await contract.violations(aireg, artifact, "show")).toBe("");
    // A relative folder, as show recognizes a path by its leading `./` on every platform.
    const versions = join(ACME, "artifacts", "engineering", "skill", "pr-review");
    const inVersions: typeof aireg = (args, options) => aireg(args, { ...options, cwd: versions });
    expect(await contract.violations(inVersions, ["show", "./1.2.0"], "show")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});

describe("kind --json", () => {
  const contract = outputContract("kind");

  test("each kind action prints data its schema describes", async ({ aireg, tmp }) => {
    expect(await contract.violations(aireg, ["skill", "new", "probe"], "new")).toBe("");

    const created = await aireg(
      ["registry", "init", "reg", "--name", "acme", "--namespace", "eng", "-y"],
      {
        cwd: tmp,
      },
    );
    expect(created.code, created.stderr).toBe(0);
    const inRegistry = (args: readonly string[]) => aireg(args, { cwd: join(tmp, "reg") });
    const named = ["--namespace", "eng"];
    expect(await contract.violations(inRegistry, ["skill", "new", "ship", ...named], "new")).toBe(
      "",
    );
    expect(await contract.violations(inRegistry, ["agent", "new", "plan", ...named], "new")).toBe(
      "",
    );
    expect(await contract.violations(inRegistry, ["skill", "bump", "ship", ...named], "bump")).toBe(
      "",
    );

    const source = join(tmp, "hello");
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\nname: hello\ndescription: Say hello.\n---\n");
    const from = ["skill", "new", "--from", source, ...named];
    expect(await contract.violations(inRegistry, from, "new")).toBe("");
    expect(contract.unchecked()).toEqual([]);
  });
});
