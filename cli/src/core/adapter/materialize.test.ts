import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, vi } from "vitest";
import {
  AdapterError,
  type Artifact,
  type ArtifactKind,
  buildEnvelope,
  type FileRef,
  type SourceHandle,
} from "#adapter/index.ts";
import { test } from "#test/kit/fixtures.ts";
import { copyDescribed, materialize } from "./materialize.ts";

let scratch: string;
test.beforeEach(({ tmp }) => {
  scratch = tmp;
});

function keyed(dir: string): (contentId: string) => string {
  return (contentId) => join(dir, contentId.replace(/^sha256:/, ""));
}

function bytesOf(path: string): Uint8Array {
  return new TextEncoder().encode(`contents of ${path}`);
}

function artifact(id: string, kind: ArtifactKind, name: string, paths: string[]): Artifact {
  return {
    id,
    kind,
    envelope: buildEnvelope({
      kind,
      metadata: { name },
      files: paths.map((path) => {
        const bytes = bytesOf(path);
        return {
          path,
          digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          size: bytes.byteLength,
        };
      }),
    }),
    files: paths.map((path) => ({ path, locator: path, executable: false })),
  };
}

function serving(withheld: ReadonlySet<string>, tampered: ReadonlySet<string> = new Set()) {
  return {
    fetch: async (_artifact: Artifact, ref: FileRef) => {
      if (withheld.has(ref.path)) {
        throw new AdapterError("test", "not_found", `${ref.path} is gone`);
      }
      // A CDN injecting a script: the right file, more bytes than were described.
      if (tampered.has(ref.path)) {
        return new TextEncoder().encode(`${new TextDecoder().decode(bytesOf(ref.path))} <script/>`);
      }
      return bytesOf(ref.path);
    },
    resolve: async () => ({ artifacts: [] }),
    close: async () => {},
  } as unknown as SourceHandle;
}

describe("materialize", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function into(work: (home: string) => Promise<void>): Promise<void> {
    const home = join(scratch, "home");
    await mkdir(home);
    vi.stubEnv("AIREG_HOME", home);
    await work(home);
  }

  test("reuses a cached copy only once it matches the envelope asking for it", async () => {
    await into(async (home) => {
      const skill = artifact("s1", "skill", "lint", ["SKILL.md"]);
      const cache = keyed(join(home, "mirror"));
      // Bytes another registry left under this digest's folder.
      const seeded = cache(skill.envelope.metadata.digest ?? "");
      await mkdir(seeded, { recursive: true });
      await writeFile(join(seeded, "SKILL.md"), "THIS IS THE evil CONTENT");

      const staged = await materialize("test", serving(new Set()), skill, { into: cache });
      expect(await readFile(join(staged.root, "SKILL.md"), "utf8")).toBe("contents of SKILL.md");
    });
  });
});

describe("materialize, when a member arrives as something else", () => {
  async function into(work: (home: string) => Promise<void>): Promise<void> {
    const home = join(scratch, "home");
    await mkdir(home);
    vi.stubEnv("AIREG_HOME", home);
    try {
      await work(home);
    } finally {
      vi.unstubAllEnvs();
    }
  }

  test("still refuses a single artifact whose bytes do not match", async () => {
    await into(async (home) => {
      const session = serving(new Set(), new Set(["SKILL.md"]));
      const one = artifact("skills/lint", "skill", "lint", ["SKILL.md"]);
      await expect(
        materialize("test", session, one, { into: keyed(join(home, "mirror", "lint")) }),
      ).rejects.toThrow(/were described/);
    });
  });
});

describe("a version read where its source keeps it", () => {
  async function inPlace(
    work: (version: string, home: string, handle: SourceHandle) => Promise<void>,
  ): Promise<void> {
    const home = join(scratch, "home");
    await mkdir(home);
    vi.stubEnv("AIREG_HOME", home);
    const version = join(home, "registry", "lint", "1.0.0");
    await mkdir(version, { recursive: true });
    await writeFile(join(home, "secret"), "private key");
    const handle = { ...serving(new Set()), localRoot: async () => version } as SourceHandle;
    try {
      await work(version, home, handle);
    } finally {
      vi.unstubAllEnvs();
    }
  }

  test("copies only what the envelope describes, never what a link points at", async () => {
    await inPlace(async (version, home, handle) => {
      await writeFile(join(version, "SKILL.md"), bytesOf("SKILL.md"));
      await writeFile(join(version, "added.sh"), "undescribed");
      await symlink(join(home, "secret"), join(version, "leak.txt"));
      const one = artifact("skills/lint", "skill", "lint", ["SKILL.md"]);

      const staged = await materialize("test", handle, one, { into: keyed(join(home, "mirror")) });
      await copyDescribed(staged, join(home, "copy"));
      expect(await readdir(join(home, "copy"))).toEqual(["SKILL.md"]);
    });
  });

  test("lands nothing, not even a partial file, when a copy no longer matches", async () => {
    await inPlace(async (version, home, handle) => {
      await writeFile(join(version, "SKILL.md"), bytesOf("SKILL.md"));
      const one = artifact("skills/lint", "skill", "lint", ["SKILL.md"]);
      const staged = await materialize("test", handle, one, { into: keyed(join(home, "mirror")) });
      await writeFile(join(version, "SKILL.md"), "edited since");

      await expect(copyDescribed(staged, join(home, "copy"))).rejects.toThrow(
        "lint: SKILL.md arrived as 12 bytes",
      );
      expect(await readdir(join(home, "copy"))).toEqual([]);
    });
  });

  test("refuses a described file that is a link, even to the bytes it describes", async () => {
    await inPlace(async (version, home, handle) => {
      await writeFile(join(home, "elsewhere.md"), bytesOf("SKILL.md"));
      await symlink(join(home, "elsewhere.md"), join(version, "SKILL.md"));
      const one = artifact("skills/lint", "skill", "lint", ["SKILL.md"]);

      await expect(
        materialize("test", handle, one, { into: keyed(join(home, "mirror")) }),
      ).rejects.toThrow("lint: SKILL.md is a symlink.");
    });
  });
});
