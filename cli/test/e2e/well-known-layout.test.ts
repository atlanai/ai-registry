import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { gitRegistry } from "#test/kit/builders/registry.ts";
import { test as base } from "#test/kit/fixtures.ts";
import { lockPath, manifestPath, writeManifestIn } from "#test/kit/scope.ts";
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

async function serving<T>(
  root: string,
  body: (url: string) => Promise<T>,
  before?: Parameters<typeof serveFolder>[1],
): Promise<T> {
  const site = await serveFolder(root, before);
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

  test("tries a busy site again rather than failing the command", async ({
    aireg,
    initialised,
    project,
    tmp,
  }) => {
    const root = await wellKnownSite(join(tmp, "site"), [{ name: "greet" }]);
    await initialised(project);
    let busy = true;
    await serving(
      root,
      async (url) => {
        const added = await aireg(["add", url, "--all"]);
        expect(added.code, added.stderr).toBe(0);
      },
      async (urlPath) => {
        if (!urlPath.endsWith("/index.json") || !busy) return undefined;
        busy = false;
        return 503;
      },
    );
    expect(busy).toBe(false);
    expect(existsSync(join(project, ".claude", "skills", "greet", "SKILL.md"))).toBe(true);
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

  test("leaves a declared registry on another git server to git", async ({
    aireg,
    git,
    project,
    tmp,
  }) => {
    const served = join(tmp, "served");
    await mkdir(served, { recursive: true });
    await git(
      tmp,
      "clone",
      "-q",
      "--bare",
      await gitRegistry(git, join(tmp, "kit")),
      "served/kit.git",
    );
    await git(join(served, "kit.git"), "update-server-info");
    await serving(served, async (url) => {
      await writeManifestIn(
        project,
        `targets: [claude]\nregistries:\n  kit: ${url}/kit\nartifacts: []\n`,
      );
      const shown = await aireg(["registry", "show", "kit"]);
      expect(shown.code, shown.stderr).toBe(0);
      expect(shown.stdout).toContain("acme/lint");
      const found = await aireg(["search", "lint"]);
      expect(found.code, found.stderr).toBe(0);
      expect(found.stdout).toContain("acme/lint");
    });
  });
});
