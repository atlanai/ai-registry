import { cp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect } from "vitest";
import skill from "#schema/kinds/skill.json" with { type: "json" };
import { registry } from "#test/kit/builders/registry.ts";
import { test as base, type Git } from "#test/kit/fixtures.ts";
import { validateRoot } from "./validate.ts";

type Builder = ReturnType<typeof registry>;

const AGENT = "---\nname: reviewer\ndescription: Reviews.\n---\nReview.\n";

/** A clean registry: a skill, and an agent that depends on it. */
function clean(root: string): Builder {
  return registry(root, { name: "team" })
    .skill("eng/lint@1.0.0", { description: "Lint it." })
    .agent("eng/reviewer@0.3.0", {
      description: "Reviews.",
      dependsOn: ["eng/skill/lint@1.0.0"],
      files: { "AGENT.md": AGENT },
    });
}

const test = base.extend("root", ({ tmp }) => join(tmp, "registry"));

async function put(root: string, path: string, body: string): Promise<void> {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), body);
}

interface Envelope {
  apiVersion: string;
  kind: string;
  metadata: Record<string, unknown>;
  files: unknown[];
  relationships?: Record<string, unknown>[];
}

interface Versions {
  versions: Record<string, unknown>[];
}

async function editJson<T>(root: string, path: string, change: (document: T) => void) {
  const at = join(root, path);
  const document = JSON.parse(await readFile(at, "utf8")) as T;
  change(document);
  await writeFile(at, JSON.stringify(document));
}

const LINT_ENVELOPE = "artifacts/eng/skill/lint/1.0.0/artifact.json";
const REVIEWER_ENVELOPE = "artifacts/eng/agent/reviewer/0.3.0/artifact.json";
const ZEROS = `sha256:${"0".repeat(64)}`;

interface Case {
  name: string;
  build?: (registry: Builder) => Builder;
  edit?: (root: string) => Promise<unknown>;
  path: string;
  message: string;
}

const CASES: Case[] = [
  {
    name: "a missing index",
    edit: (root) => rm(join(root, "index.json")),
    path: "index.json",
    message: "is missing",
  },
  {
    name: "an index that is not JSON",
    edit: (root) => writeFile(join(root, "index.json"), "{"),
    path: "index.json",
    message: "is not valid JSON",
  },
  {
    name: "a registry that does not serve files",
    edit: async (root) => {
      const document = JSON.parse(await readFile(join(root, "registry.json"), "utf8"));
      await writeFile(
        join(root, "registry.json"),
        JSON.stringify({ ...document, capabilities: [] }),
      );
    },
    path: "registry.json",
    message: 'capabilities must include "files"',
  },
  {
    name: "a folder the path grammar refuses",
    edit: (root) =>
      mkdir(join(root, "artifacts", "Eng!", "skill", "x", "1.0.0"), { recursive: true }),
    path: "artifacts/Eng!",
    message: "is not a namespace",
  },
  {
    name: "a name Windows keeps for a device",
    edit: (root) =>
      mkdir(join(root, "artifacts", "eng", "skill", "lpt9", "1.0.0"), { recursive: true }),
    path: "artifacts/eng/skill/lpt9",
    message: "is a device name on Windows",
  },
  {
    name: "a kind the registry does not hold",
    edit: (root) => put(root, "artifacts/eng/tool/x/1.0.0/a.md", "x"),
    path: "artifacts/eng/tool/x/1.0.0",
    message: '"tool" is not a kind this registry holds',
  },
  {
    name: "a version without its kind's entry file",
    edit: (root) => put(root, "artifacts/eng/skill/fmt/1.0.0/notes.md", "x"),
    path: "artifacts/eng/skill/fmt/1.0.0",
    message: "has no SKILL.md",
  },
  {
    name: "front matter that names another artifact",
    edit: (root) =>
      put(
        root,
        "artifacts/eng/skill/fmt/1.0.0/SKILL.md",
        "---\nname: other\ndescription: d\n---\n",
      ),
    path: "artifacts/eng/skill/fmt/1.0.0",
    message: 'is named "other" in its front matter',
  },
  {
    name: "front matter that does not parse",
    edit: (root) =>
      put(
        root,
        "artifacts/eng/skill/fmt/1.0.0/SKILL.md",
        "---\nname: fmt\ndescription: Steps: read, then act.\n---\n",
      ),
    path: "artifacts/eng/skill/fmt/1.0.0",
    message: "does not parse as YAML at line 3; quote a value that contains `: `",
  },
  {
    name: "a dependency the registry does not hold",
    build: (registry) =>
      registry.agent("eng/helper@1.0.0", {
        dependsOn: ["eng/skill/gone@1.0.0"],
        files: { "AGENT.md": AGENT.replace("name: reviewer", "name: helper") },
      }),
    path: "artifacts/eng/agent/helper/1.0.0",
    message: "depends on eng/skill/gone@1.0.0, which this registry does not hold",
  },
  {
    name: "a released file edited in place",
    edit: (root) =>
      put(
        root,
        "artifacts/eng/skill/lint/1.0.0/SKILL.md",
        "---\nname: lint\ndescription: x\n---\n",
      ),
    path: "artifacts/eng/skill/lint/1.0.0/SKILL.md",
    message: "changed since 1.0.0 was released",
  },
  {
    name: "a released envelope that is JSON but not an object",
    edit: (root) => writeFile(join(root, "artifacts/eng/skill/lint/1.0.0/artifact.json"), "null"),
    path: "artifacts/eng/skill/lint/1.0.0/artifact.json",
    message: "was edited",
  },
  {
    name: "a file path that would make the version a repository",
    edit: async (root) => {
      const at = join(root, "artifacts/eng/skill/lint/1.0.0/artifact.json");
      const envelope = JSON.parse(await readFile(at, "utf8"));
      envelope.files.push({ path: ".git/config", digest: `sha256:${"0".repeat(64)}`, size: 0 });
      await writeFile(at, JSON.stringify(envelope));
    },
    path: "artifacts/eng/skill/lint/1.0.0/artifact.json",
    message: 'describes ".git/config", which is not a path inside the artifact',
  },
  {
    name: "a kind manifest the registry serves that does not parse",
    edit: async (root) => {
      const document = JSON.parse(await readFile(join(root, "registry.json"), "utf8"));
      const kinds = [{ name: "skill", manifest_url: "kinds/skill.json" }, { name: "agent" }];
      await writeFile(join(root, "registry.json"), JSON.stringify({ ...document, kinds }));
      await put(root, "kinds/skill.json", "{");
    },
    path: "kinds/skill.json",
    message: 'is not valid JSON, so "skill" is checked against the one aireg bundles',
  },
  {
    name: "a custom kind's manifest with a pattern aireg cannot run",
    edit: async (root) => {
      const document = JSON.parse(await readFile(join(root, "registry.json"), "utf8"));
      const prompt = { name: "prompt", manifest_url: "kinds/prompt.json" };
      const kinds = [{ name: "skill" }, { name: "agent" }, prompt];
      await writeFile(join(root, "registry.json"), JSON.stringify({ ...document, kinds }));
      const name = { ...skill.properties.name, pattern: "^(?!draft-)[a-z-]+$" };
      const manifest = { ...skill, properties: { ...skill.properties, name } };
      await put(root, "kinds/prompt.json", JSON.stringify(manifest));
    },
    path: "kinds/prompt.json",
    message: `has an invalid kind schema: pattern "^(?!draft-)[a-z-]+$" uses syntax aireg does not support: invalid or unsupported Perl syntax at (?!, so "prompt" is left out and its artifacts fail`,
  },
  {
    name: "a kind manifest the registry serves with a named backreference",
    edit: async (root) => {
      const document = JSON.parse(await readFile(join(root, "registry.json"), "utf8"));
      const kinds = [{ name: "skill", manifest_url: "kinds/skill.json" }, { name: "agent" }];
      await writeFile(join(root, "registry.json"), JSON.stringify({ ...document, kinds }));
      const name = { ...skill.properties.name, pattern: "^(?<c>[a-z])\\k<c>$" };
      const manifest = { ...skill, properties: { ...skill.properties, name } };
      await put(root, "kinds/skill.json", JSON.stringify(manifest));
    },
    path: "kinds/skill.json",
    message: 'a named backreference, so "skill" is checked against the one aireg bundles',
  },
  {
    name: "a released version folder deleted",
    edit: (root) => rm(join(root, "artifacts/eng/agent/reviewer/0.3.0"), { recursive: true }),
    path: "artifacts/eng/agent/reviewer/0.3.0",
    message: "is missing, but versions.json lists 0.3.0",
  },
  {
    name: "an index row for an artifact deleted",
    edit: (root) => rm(join(root, "artifacts/eng/agent/reviewer"), { recursive: true }),
    path: "index.json",
    message: "lists eng/agent/reviewer, which has no versions.json",
  },
  {
    name: "a catalog digest that does not cover its row",
    edit: async (root) => {
      const at = join(root, "artifacts/eng/skill/lint/versions.json");
      const document = JSON.parse(await readFile(at, "utf8"));
      document.versions[0].catalog_digest = `sha256:${"0".repeat(64)}`;
      await writeFile(at, JSON.stringify(document));
    },
    path: "artifacts/eng/skill/lint/versions.json",
    message: `catalog_digest of 1.0.0 is sha256:${"0".repeat(64)}, but its row and envelope give`,
  },
  {
    name: "a symlink in a version",
    edit: (root) => symlink("/etc/hosts", join(root, "artifacts/eng/skill/lint/1.0.0/hosts")),
    path: "artifacts/eng/skill/lint/1.0.0/hosts",
    message: "is a symlink",
  },
  {
    name: "a registry.json its schema refuses",
    edit: (root) =>
      editJson<Record<string, unknown>>(root, "registry.json", (document) => {
        document.description = 42;
      }),
    path: "registry.json",
    message: "`description` must be string",
  },
  {
    name: "a blob_url without {digest}",
    edit: (root) =>
      editJson<Record<string, unknown>>(root, "registry.json", (document) => {
        document.blob_url = "blobs/all";
      }),
    path: "registry.json",
    message: '`blob_url` "blobs/all" does not match \\{digest\\}',
  },
  {
    name: "a relative blob_url outside the registry",
    edit: (root) =>
      editJson<Record<string, unknown>>(root, "registry.json", (document) => {
        document.blob_url = "../blobs/{digest}";
      }),
    path: "registry.json",
    message: "blob_url must stay inside the registry",
  },
  {
    name: "an index.json its schema refuses",
    edit: (root) =>
      editJson<{ entries: Record<string, unknown>[] }>(root, "index.json", (document) => {
        (document.entries[0] as Record<string, unknown>).status = "live";
      }),
    path: "index.json",
    message: "`entries.0.status` must be equal to one of the allowed values",
  },
  {
    name: "an artifact listed twice in index.json",
    edit: (root) =>
      editJson<{ entries: unknown[] }>(root, "index.json", (document) => {
        document.entries.push(document.entries[0]);
      }),
    path: "index.json",
    message: "lists eng/skill/lint twice",
  },
  {
    name: "a versions.json row without published_at",
    edit: (root) =>
      editJson<Versions>(root, "artifacts/eng/skill/lint/versions.json", (document) => {
        const [{ published_at: _dropped, ...row } = {}, ...rest] = document.versions;
        document.versions = [row, ...rest];
      }),
    path: "artifacts/eng/skill/lint/versions.json",
    message: "`versions.0.published_at` is required",
  },
  {
    name: "a version listed twice in versions.json",
    edit: (root) =>
      editJson<Versions>(root, "artifacts/eng/skill/lint/versions.json", (document) => {
        document.versions.push({ ...document.versions[0] });
      }),
    path: "artifacts/eng/skill/lint/versions.json",
    message: "lists 1.0.0 twice",
  },
  {
    name: "an envelope that describes no files",
    edit: (root) =>
      editJson<Envelope>(root, LINT_ENVELOPE, (envelope) => {
        envelope.files = [];
      }),
    path: LINT_ENVELOPE,
    message: "`files` must NOT have fewer than 1 items",
  },
  {
    name: "an envelope named for another folder",
    edit: (root) =>
      editJson<Envelope>(root, LINT_ENVELOPE, (envelope) => {
        envelope.metadata.name = "format";
      }),
    path: LINT_ENVELOPE,
    message: "metadata.name is format, but its folder says lint",
  },
  {
    name: "an envelope of another kind than its folder",
    edit: (root) =>
      editJson<Envelope>(root, LINT_ENVELOPE, (envelope) => {
        envelope.kind = "agent";
      }),
    path: LINT_ENVELOPE,
    message: "kind is agent, but its folder says skill",
  },
  {
    name: "a version with two sources",
    edit: (root) =>
      editJson<Envelope>(root, REVIEWER_ENVELOPE, (envelope) => {
        envelope.relationships = [
          { rel_type: "derived_from", to: "eng/agent/a@1.0.0" },
          { rel_type: "derived_from", to: "eng/agent/b@1.0.0" },
        ];
      }),
    path: "artifacts/eng/agent/reviewer/0.3.0",
    message: "has 2 derived_from edges, and a version has at most one source",
  },
  {
    name: "a source of another kind",
    edit: (root) =>
      editJson<Envelope>(root, REVIEWER_ENVELOPE, (envelope) => {
        envelope.relationships = [{ rel_type: "derived_from", to: "eng/skill/lint@1.0.0" }];
      }),
    path: "artifacts/eng/agent/reviewer/0.3.0",
    message: "is derived from eng/skill/lint@1.0.0, which is not of kind agent",
  },
  {
    name: "a registry_url on an edge other than derived_from",
    edit: (root) =>
      editJson<Envelope>(root, REVIEWER_ENVELOPE, (envelope) => {
        envelope.relationships = [
          {
            rel_type: "depends_on",
            to: "eng/skill/lint@1.0.0",
            registry_url: "https://registry.example.com",
          },
        ];
      }),
    path: "artifacts/eng/agent/reviewer/0.3.0",
    message: "has a depends_on edge with registry_url, which only a derived_from edge takes",
  },
  {
    name: "a source in another registry without its digest",
    edit: (root) =>
      editJson<Envelope>(root, REVIEWER_ENVELOPE, (envelope) => {
        envelope.relationships = [
          {
            rel_type: "derived_from",
            to: "eng/agent/reviewer@0.1.0",
            registry_url: "https://registry.example.com",
          },
        ];
      }),
    path: "artifacts/eng/agent/reviewer/0.3.0",
    message: "is derived from eng/agent/reviewer@0.1.0 at a registry_url, so its edge needs",
  },
  {
    name: "a source in this registry with another digest",
    build: (registry) => registry.skill("eng/format@1.0.0", { description: "Format it." }),
    edit: (root) =>
      editJson<Envelope>(root, "artifacts/eng/skill/format/1.0.0/artifact.json", (envelope) => {
        envelope.relationships = [
          { rel_type: "derived_from", to: "eng/skill/lint@1.0.0", digest: ZEROS },
        ];
      }),
    path: "artifacts/eng/skill/format/1.0.0",
    message: `is derived from eng/skill/lint@1.0.0, whose content digest is sha256:`,
  },
];

describe("validateRoot", () => {
  test("finds nothing wrong with a registry written to the spec", async ({ root }) => {
    const validated = await validateRoot(await clean(root).write());

    expect(validated).toMatchObject({ name: "team", namespaces: 1, artifacts: 2, versions: 2 });
    expect(validated.problems).toEqual([]);
  });

  test("keeps taking an agent released with a runtime block", async ({ root }) => {
    const agent =
      "---\nname: reviewer\ndescription: Reviews.\nruntime:\n  target: claude-code\n---\nReview.\n";
    await registry(root, { name: "team" })
      .agent("eng/reviewer@0.3.0", { description: "Reviews.", files: { "AGENT.md": agent } })
      .write();

    expect((await validateRoot(root)).problems).toEqual([]);
  });

  test.for(CASES)("names $name", async (each, { root }) => {
    await (each.build ?? ((registry) => registry))(clean(root)).write();
    await each.edit?.(root);

    const { problems } = await validateRoot(root);

    expect(problems).toContainEqual(
      expect.objectContaining({ path: each.path, message: expect.stringContaining(each.message) }),
    );
  });
});

const ACME = join(dirname(fileURLToPath(import.meta.url)), "../../../../../examples/acme-registry");
const RUBRIC_BLOB = "blobs/sha256/28eb2235f00fa89d30904eb6e4a3625dca764a66a67aa9d55c56218c5138fc0c";

describe("validateRoot on blob storage", () => {
  test("names the blob, not the version, when a released blob is gone", async ({ root }) => {
    await cp(ACME, root, { recursive: true });
    await rm(join(root, RUBRIC_BLOB));

    const { problems } = await validateRoot(root);

    expect(problems).toContainEqual({
      path: RUBRIC_BLOB,
      message: "is missing, but pr-review 1.2.0 keeps assets/rubric.json there",
      fix: "restore the blob, or point blob_url in registry.json at where it is",
    });
  });

  test("leaves a blob on another host to whoever fetches it", async ({ root }) => {
    await cp(ACME, root, { recursive: true });
    const at = join(root, "registry.json");
    const document = JSON.parse(await readFile(at, "utf8"));
    document.blob_url = "https://cdn.example.com/blobs/sha256/{digest}";
    await writeFile(at, JSON.stringify(document));
    await rm(join(root, RUBRIC_BLOB));

    expect((await validateRoot(root)).problems).toEqual([]);
  });

  test("checks the catalog digests the example registry carries", async ({ root }) => {
    await cp(ACME, root, { recursive: true });

    expect((await validateRoot(root)).problems).toEqual([]);
  });
});

describe("validateRoot on an MCP server", () => {
  const VERSION = "artifacts/engineering/mcp_server/issue-tracker/1.2.0";
  const edit = async <T>(root: string, file: string, change: (document: T) => void) => {
    const at = join(root, VERSION, file);
    const document = JSON.parse(await readFile(at, "utf8")) as T;
    change(document);
    await writeFile(at, JSON.stringify(document));
  };
  const messages = async (root: string) =>
    (await validateRoot(root)).problems.map((problem) => problem.message);

  test("checks server.json against the MCP Registry's draft-07 schema", async ({ root }) => {
    await cp(ACME, root, { recursive: true });
    await edit<{ packages: [{ transport: unknown }] }>(root, "server.json", (server) => {
      server.packages[0].transport = { type: "carrier-pigeon" };
    });

    const found = await messages(root);
    const invalid =
      "server.json: `packages.0.transport.type` must be equal to one of the allowed values";
    expect(found.filter((message) => message === invalid)).toHaveLength(1);
  });

  test("names the JSON file that does not parse", async ({ root }) => {
    await cp(ACME, root, { recursive: true });
    await writeFile(join(root, VERSION, "server.json"), "{");

    const found = await messages(root);
    expect(found.some((message) => message.startsWith("server.json does not parse:"))).toBe(true);
  });

  test("says once that server.json is missing, and nothing of front matter", async ({ root }) => {
    await cp(ACME, root, { recursive: true });
    await rm(join(root, VERSION, "server.json"));

    const found = await messages(root);
    expect(found.filter((message) => message === "has no server.json")).toHaveLength(1);
    expect(found.some((message) => message.includes("front matter"))).toBe(false);
  });

  test("reports an unfilled description once, where server.json holds it", async ({ root }) => {
    await cp(ACME, root, { recursive: true });
    await edit<{ description: string }>(root, "server.json", (server) => {
      server.description = "TODO";
    });

    const found = await messages(root);
    expect(found).toContain("server.json: `description` is still TODO");
    expect(found).not.toContain("`description` is still TODO");
  });

  test("refuses an artifact.json whose spec its server.json does not give", async ({ root }) => {
    await cp(ACME, root, { recursive: true });
    await edit<{ spec: { description: string } }>(root, "artifact.json", (envelope) => {
      envelope.spec.description = "Something else.";
    });

    expect(await messages(root)).toContain(
      "has a `spec` that its files do not give; run `aireg registry index` to write it again",
    );
  });
});

describe("validateRoot against a base", () => {
  const LINT = "artifacts/eng/skill/lint";

  const WITHDRAW = 'to withdraw a release, set "yanked": true in its versions.json instead';

  async function released(root: string, git: Git): Promise<string> {
    await registry(root, { name: "team" })
      .skill("eng/lint@1.0.0", { description: "Lint it." })
      .skill("eng/lint@1.1.0", { description: "Lint it more." })
      .write();
    await git.init(root);
    return git.commit(root, "release");
  }

  async function rewrite(root: string, change: (document: { versions: unknown[] }) => unknown) {
    const at = join(root, LINT, "versions.json");
    const document = JSON.parse(await readFile(at, "utf8"));
    await writeFile(at, JSON.stringify(change(document) ?? document));
  }

  test("reads a compact versions.json in the base like any other", async ({ root, git }) => {
    await registry(root, { name: "team" }).skill("eng/lint@1.0.0").write();
    await rewrite(root, () => undefined);
    await git.init(root);
    const base = await git.commit(root, "release");
    await put(root, `${LINT}/1.0.0/SKILL.md`, "---\nname: lint\ndescription: x\n---\n");

    const { problems } = await validateRoot(root, { base });

    expect(problems).toContainEqual(
      expect.objectContaining({
        path: `${LINT}/1.0.0/SKILL.md`,
        message: "changed since 1.0.0 was released",
        fix: `aireg skill bump lint --namespace eng && git checkout ${base} -- ${LINT}/1.0.0 && aireg registry index`,
      }),
    );
  });

  test("restores an older release first, since a bump copies only the newest", async ({
    root,
    git,
  }) => {
    const base = await released(root, git);
    await put(root, `${LINT}/1.0.0/SKILL.md`, "---\nname: lint\ndescription: x\n---\n");

    expect((await validateRoot(root, { base })).problems).toContainEqual({
      path: `${LINT}/1.0.0/SKILL.md`,
      message: "changed since 1.0.0 was released",
      fix: `git checkout ${base} -- ${LINT}/1.0.0, then make the change in a new version: aireg skill bump lint --namespace eng`,
    });
  });

  test("accepts rows in another order", async ({ root, git }) => {
    const base = await released(root, git);
    await rewrite(root, (document) => {
      document.versions.reverse();
    });

    expect((await validateRoot(root, { base })).problems).toEqual([]);
  });

  test("refuses to delete a released version", async ({ root, git }) => {
    const base = await released(root, git);
    await rm(join(root, LINT, "1.0.0"), { recursive: true });

    expect((await validateRoot(root, { base })).problems).toContainEqual({
      path: `${LINT}/1.0.0`,
      message: "is missing, but versions.json lists 1.0.0",
      fix: `restore ${LINT}/1.0.0/, or if 1.0.0 was never released, remove it from versions.json`,
    });
  });

  test("refuses to delete a released artifact", async ({ root, git }) => {
    const base = await released(root, git);
    await rm(join(root, LINT), { recursive: true });

    const { problems } = await validateRoot(root, { base });

    expect(problems).toContainEqual({
      path: `${LINT}/versions.json`,
      message: "is missing, but 1.0.0 was released",
      fix: `git checkout ${base} -- ${LINT}; ${WITHDRAW}`,
    });
    expect(problems).toContainEqual({
      path: `${LINT}/versions.json`,
      message: "is missing, but 1.1.0 was released",
      fix: `git checkout ${base} -- ${LINT}; ${WITHDRAW}`,
    });
  });

  test("refuses to move a released artifact to another namespace", async ({ root, git }) => {
    const base = await released(root, git);
    await mkdir(join(root, "artifacts/platform/skill"), { recursive: true });
    await rename(join(root, LINT), join(root, "artifacts/platform/skill/lint"));
    // Staged, so git pairs the old and new paths as a rename, as it does in a pull request.
    await git(root, "add", "-A");

    expect((await validateRoot(root, { base })).problems).toContainEqual({
      path: `${LINT}/versions.json`,
      message: "is missing, but 1.0.0 was released",
      fix: `git checkout ${base} -- ${LINT}; ${WITHDRAW}`,
    });
  });

  test("refuses to drop a released row", async ({ root, git }) => {
    const base = await released(root, git);
    await rewrite(root, (document) => {
      document.versions = document.versions.filter(
        (row) => (row as { version: string }).version !== "1.0.0",
      );
    });

    expect((await validateRoot(root, { base })).problems).toContainEqual({
      path: `${LINT}/versions.json`,
      message: "no longer lists 1.0.0, which was released",
    });
  });
});
