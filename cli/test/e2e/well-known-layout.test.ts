import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test as base } from "#test/kit/fixtures.ts";
import { lockPath, manifestPath } from "#test/kit/scope.ts";
import { serveFolder, tarGz, wellKnownSite } from "#test/kit/site.ts";
import { projectTemplate } from "#test/kit/template.ts";

const test = base.extend("initialised", { scope: "file" }, ({ fileTmp }) =>
  projectTemplate(join(fileTmp, "initialised"), [["init", "--for", "claude-code"]]),
);

const fill = tarGz([
  {
    path: "SKILL.md",
    body: "---\nname: fill\ndescription: Fill forms.\n---\nRun scripts/fill.sh.\n",
  },
  { path: "scripts/fill.sh", body: "#!/bin/sh\necho fill\n", mode: 0o755 },
]);

async function serving<T>(root: string, body: (url: string) => Promise<T>): Promise<T> {
  const site = await serveFolder(root);
  try {
    return await body(site.url);
  } finally {
    await site.close();
  }
}

describe("a site's Agent Skills index", () => {
  test("installs each skill it lists, a SKILL.md or an archive, once its digest checks out", async ({
    aireg,
    initialised,
    project,
    tmp,
  }) => {
    const root = await wellKnownSite(join(tmp, "site"), [
      { name: "greet" },
      { name: "fill", type: "archive", archive: fill },
    ]);
    await initialised(project);
    await serving(root, async (url) => {
      const added = await aireg(["add", url, "--all"]);
      expect(added.code, added.stderr).toBe(0);
    });
    const skills = join(project, ".claude", "skills");
    expect(existsSync(join(skills, "greet", "SKILL.md"))).toBe(true);
    expect(await readFile(join(skills, "fill", "scripts", "fill.sh"), "utf8")).toBe(
      "#!/bin/sh\necho fill\n",
    );
    expect(await readFile(manifestPath(project), "utf8")).toContain("layout: well-known");
    expect(await readFile(lockPath(project), "utf8")).toContain("adapter: well-known");
  });

  test("installs nothing from a site whose bytes do not match its digest", async ({
    aireg,
    initialised,
    project,
    tmp,
  }) => {
    const root = await wellKnownSite(join(tmp, "site"), [
      { name: "greet" },
      { name: "fill", type: "archive", archive: fill, digest: `sha256:${"0".repeat(64)}` },
    ]);
    await initialised(project);
    await serving(root, async (url) => {
      const added = await aireg(["add", url, "--all"]);
      expect(added.code).toBe(1);
      expect(added.stderr).toContain(
        `the sha256:${"0".repeat(64)} the index gives, so nothing was installed from it.`,
      );
    });
    expect(existsSync(join(project, ".claude", "skills", "greet"))).toBe(false);
  });

  test("refuses an index in another format, and the older one without digests", async ({
    aireg,
    initialised,
    project,
    tmp,
  }) => {
    const other = await wellKnownSite(
      join(tmp, "other"),
      [{ name: "greet" }],
      "https://example.test/9.json",
    );
    const legacy = join(tmp, "legacy");
    await mkdir(join(legacy, ".well-known", "skills"), { recursive: true });
    await writeFile(join(legacy, ".well-known", "skills", "index.json"), '{"skills":[]}');
    await initialised(project);
    await serving(other, async (url) => {
      const added = await aireg(["add", url, "--all"]);
      expect(added.code).toBe(1);
      expect(added.stderr).toContain(
        'is an index in "https://example.test/9.json", and aireg reads only',
      );
    });
    await serving(legacy, async (url) => {
      const added = await aireg(["add", url, "--all"]);
      expect(added.code).toBe(1);
      expect(added.stderr).toContain("index, which gives no digests, so aireg does not read it.");
    });
  });

  test("refuses an archive that reaches outside itself, and another host without https", async ({
    aireg,
    initialised,
    project,
    tmp,
  }) => {
    const escaping = await wellKnownSite(join(tmp, "escaping"), [
      { name: "fill", type: "archive", archive: tarGz([{ path: "../escape", body: "x" }]) },
    ]);
    const elsewhere = await wellKnownSite(join(tmp, "elsewhere"), [
      { name: "greet", url: "http://127.0.0.1:9/greet/SKILL.md" },
    ]);
    await initialised(project);
    await serving(escaping, async (url) => {
      const added = await aireg(["add", url, "--all"]);
      expect(added.code).toBe(1);
      expect(added.stderr).toContain(
        `fill's archive holds "../escape", which is not a path inside it.`,
      );
    });
    await serving(elsewhere, async (url) => {
      const added = await aireg(["add", url, "--all"]);
      expect(added.code).toBe(1);
      expect(added.stderr).toContain("which is another host without https.");
    });
  });
});
