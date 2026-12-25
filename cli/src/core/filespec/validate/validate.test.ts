import { cp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect } from "vitest";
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
    name: "a folder the path grammar refuses",
    edit: (root) =>
      mkdir(join(root, "artifacts", "Eng!", "skill", "x", "1.0.0"), { recursive: true }),
    path: "artifacts/Eng!",
    message: "is not a namespace",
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
    name: "a relative blob_url outside the registry",
    edit: (root) =>
      editJson<Record<string, unknown>>(root, "registry.json", (document) => {
        document.blob_url = "../blobs/{digest}";
      }),
    path: "registry.json",
    message: "blob_url must stay inside the registry",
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
    name: "a version listed twice in versions.json",
    edit: (root) =>
      editJson<Versions>(root, "artifacts/eng/skill/lint/versions.json", (document) => {
        document.versions.push({ ...document.versions[0] });
      }),
    path: "artifacts/eng/skill/lint/versions.json",
    message: "lists 1.0.0 twice",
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
];

describe("validateRoot", () => {
  test("finds nothing wrong with a registry written to the spec", async ({ root }) => {
    const validated = await validateRoot(await clean(root).write());

    expect(validated).toMatchObject({ name: "team", namespaces: 1, artifacts: 2, versions: 2 });
    expect(validated.problems).toEqual([]);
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

describe("validateRoot against the spec's schemas and edges", () => {
  test("names each document its schema refuses", async ({ root }) => {
    await clean(root).write();
    await editJson<Record<string, unknown>>(root, "registry.json", (document) => {
      document.description = 42;
    });
    await editJson<{ entries: Record<string, unknown>[] }>(root, "index.json", (document) => {
      (document.entries[0] as Record<string, unknown>).status = "live";
    });
    await editJson<Versions>(root, "artifacts/eng/skill/lint/versions.json", (document) => {
      const [{ published_at: _dropped, ...row } = {}, ...rest] = document.versions;
      document.versions = [row, ...rest];
    });
    await editJson<Envelope>(root, LINT_ENVELOPE, (envelope) => {
      envelope.files = [];
    });

    const { problems } = await validateRoot(root);

    for (const [path, message] of [
      ["registry.json", "`description` must be string"],
      ["index.json", "`entries.0.status` must be equal to one of the allowed values"],
      ["artifacts/eng/skill/lint/versions.json", "`versions.0.published_at` is required"],
      [LINT_ENVELOPE, "`files` must NOT have fewer than 1 items"],
    ] as const) {
      expect(problems).toContainEqual(
        expect.objectContaining({ path, message: expect.stringContaining(message) }),
      );
    }
  });

  test("holds derived_from edges to the spec's rules", async ({ root }) => {
    await clean(root).write();
    await editJson<Envelope>(root, REVIEWER_ENVELOPE, (envelope) => {
      envelope.relationships = [
        {
          rel_type: "depends_on",
          to: "eng/skill/lint@1.0.0",
          registry_url: "https://registry.example.com",
        },
        { rel_type: "derived_from", to: "eng/skill/lint@1.0.0", digest: ZEROS },
        {
          rel_type: "derived_from",
          to: "eng/agent/reviewer@0.1.0",
          registry_url: "https://registry.example.com",
        },
      ];
    });

    const { problems } = await validateRoot(root);

    for (const message of [
      "has 2 derived_from edges, and a version has at most one source",
      "has a depends_on edge with registry_url, which only a derived_from edge takes",
      "is derived from eng/skill/lint@1.0.0, which is not of kind agent",
      "is derived from eng/skill/lint@1.0.0, whose content digest is sha256:",
      "is derived from eng/agent/reviewer@0.1.0 at a registry_url, so its edge needs",
    ]) {
      expect(problems).toContainEqual(
        expect.objectContaining({
          path: "artifacts/eng/agent/reviewer/0.3.0",
          message: expect.stringContaining(message),
        }),
      );
    }
  });
});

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
});

describe("validateRoot against a base", () => {
  const LINT = "artifacts/eng/skill/lint";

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

  test("refuses to delete a released version", async ({ root, git }) => {
    const base = await released(root, git);
    await rm(join(root, LINT, "1.0.0"), { recursive: true });

    expect((await validateRoot(root, { base })).problems).toContainEqual({
      path: `${LINT}/1.0.0`,
      message: "is missing, but versions.json lists 1.0.0",
      fix: `restore ${LINT}/1.0.0/, or if 1.0.0 was never released, remove it from versions.json`,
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
