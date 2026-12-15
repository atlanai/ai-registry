import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect } from "vitest";
import { digest } from "#core/fs/digest.ts";
import { roots } from "#core/store/paths.ts";
import { test } from "#test/kit/fixtures.ts";
import {
  emptyLock,
  formatLock,
  LOCK_VERSION,
  type Lock,
  type LockArtifact,
  LockError,
  parseLock,
  readLock,
  writeLock,
} from "./lock.ts";

function lock(): Lock {
  return {
    version: LOCK_VERSION,
    registries: {
      kit: {
        location: "acme/kit",
        adapter: "git",
        key: "sha256:kit",
        config: {},
        revision: "a".repeat(40),
      },
    },
    artifacts: {
      review: {
        registry: "kit",
        id: "skills/review",
        name: "review",
        kind: "skill",
        namespace: undefined,
        address: "skills/review",
        path: "artifacts/copy",
        origin: undefined,
        content: "sha256:r",
        version: undefined,
        digest: "sha256:1",
        links: [{ target: "claude-code", path: ".claude/skills/review", mode: "symlink" }],
      },
      lint: {
        registry: "kit",
        id: "skills/lint",
        name: "lint",
        kind: "skill",
        namespace: undefined,
        address: "skills/lint",
        path: "artifacts/copy",
        origin: undefined,
        content: "sha256:l",
        version: undefined,
        digest: "sha256:2",
        links: [],
      },
    },
  };
}

describe("formatLock", () => {
  test("round-trips byte for byte, keeping every source and artifact field", () => {
    const hosted = {
      location: "https://registry.example.test",
      adapter: "acme",
      key: "sha256:hosted",
      config: { team: "platform" },
      revision: undefined,
    };
    const value = lock();
    value.registries.hosted = hosted;
    const once = formatLock(value);
    expect(formatLock(parseLock(once))).toBe(once);

    const back = parseLock(once);
    expect(back.registries).toEqual(value.registries);
    expect(back.artifacts.review).toEqual(value.artifacts.review);
    expect(back.artifacts.lint).toEqual(value.artifacts.lint);
  });

  test("writes the digest aireg 0.1 checks, with the framed one beside it", async ({ tmp }) => {
    const copy = join(tmp, "copy");
    await mkdir(copy);
    await writeFile(join(copy, "SKILL.md"), "hello\n");
    const framed = await digest(copy);
    const earlier = `sha256:${createHash("sha256").update("SKILL.md 0 hello\n ").digest("hex")}`;
    const value = lock();
    const review = value.artifacts.review as LockArtifact;
    review.digest = framed;
    review.links = [
      { target: "claude-code", path: ".claude/skills/review", mode: "copy", digest: framed },
    ];

    const text = formatLock(value);
    expect(text.match(new RegExp(`digest: ${earlier}`, "g"))).toHaveLength(2);
    expect(text.match(new RegExp(`framed: ${framed}`, "g"))).toHaveLength(2);
    expect(parseLock(text).artifacts.review?.digest).toBe(framed);
    expect(formatLock(parseLock(text))).toBe(text);
  });
});

describe("parseLock", () => {
  test("refuses a lock it cannot read rather than reading it as empty", () => {
    // Read as empty, the next install would overwrite every edit the lock protects.
    expect(() => parseLock(`<<<<<<< HEAD\n${formatLock(lock())}`)).toThrow(/merge conflict/);
    expect(() => parseLock("version: 1\nartifacts: [\n")).toThrow(LockError);
    expect(() => parseLock("[]")).toThrow(LockError);
  });

  test("refuses a section or a row it cannot read rather than dropping it", () => {
    const head = "version: 1\nregistries:\n  kit: {source: x, adapter: git, key: k}\n";
    const row = (extra: string) =>
      `${head}artifacts:\n  lint:\n    registry: kit\n    name: lint\n${extra}`;
    expect(() => parseLock("version: 1\nregistries: hello\n")).toThrow(
      /`registries:` that is not a mapping/,
    );
    expect(() => parseLock(`${head}artifacts: [lint]\n`)).toThrow(
      /`artifacts:` that is not a mapping/,
    );
    expect(() => parseLock("version: 1\nregistries:\n  kit: {source: x}\n")).toThrow(
      /registry "kit" it cannot read/,
    );
    expect(() => parseLock(row(""))).toThrow(/artifact "lint" it cannot read/);
    const linked = (mode: string) =>
      row(
        `    kind: skill\n    links:\n      - {target: claude, path: .claude/skills/lint, mode: ${mode}}\n`,
      );
    expect(parseLock(linked("copy")).artifacts.lint?.links[0]?.mode).toBe("copy");
    expect(() => parseLock(linked("hardlink"))).toThrow(/artifact "lint" it cannot read/);
    expect(() => parseLock(row("    kind: skill\n    origin: here\n"))).toThrow(
      /artifact "lint" it cannot read/,
    );
  });
  test("refuses a row whose names or paths would reach outside the scope", () => {
    const head = "version: 1\nregistries:\n  kit: {source: x, adapter: git, key: k}\n";
    const row = (key: string, fields: string) =>
      `${head}artifacts:\n  ${JSON.stringify(key)}:\n    registry: kit\n    kind: skill\n${fields}`;
    const named = (name: string) => row("lint", `    name: ${JSON.stringify(name)}\n`);
    const at = (field: string) => row("lint", `    name: lint\n${field}`);
    expect(parseLock(named("lint")).artifacts.lint?.name).toBe("lint");
    expect(parseLock(row("eng/lint", "    name: lint\n")).artifacts["eng/lint"]).toBeDefined();
    for (const text of [
      named("../../.claude/skills/wip"),
      named("a\\b"),
      named(".."),
      row("..", "    name: lint\n"),
      at("    path: ../outside\n"),
      at("    path: /etc\n"),
      at("    links:\n      - {target: claude, path: ../../.claude/skills/x, mode: symlink}\n"),
      at("    links:\n      - {target: claude, path: /abs/x, mode: symlink}\n"),
      at("    origin: {target: claude, path: .claude\\skills\\x, step: s}\n"),
    ]) {
      expect(() => parseLock(text), text).toThrow(/it cannot read/);
    }
  });
});

describe("a lock an earlier aireg wrote", () => {
  const text = [
    "version: 1",
    "registries:",
    "  kit: { source: acme/kit, adapter: git, key: sha256:kit }",
    "artifacts:",
    "  lint:",
    "    registry: kit",
    "    name: lint",
    "    kind: skill",
    "    path: artifacts/lint",
    "    digest: sha256:1",
    "    origin: { harness: claude, path: .claude/skills/lint }",
    "    links:",
    "      - { harness: claude, path: .claude/skills/lint, mode: symlink }",
    "    blocked:",
    "      - { harness: agents, path: .agents/skills/lint }",
    "",
  ].join("\n");

  test("reads each `harness:` as `target:`", () => {
    const row = parseLock(text).artifacts.lint;
    expect(row?.origin).toEqual({ target: "claude", path: ".claude/skills/lint", step: "" });
    expect(row?.links).toEqual([
      { target: "claude", path: ".claude/skills/lint", mode: "symlink" },
    ]);
    expect(row?.blocked).toEqual([{ target: "agents", path: ".agents/skills/lint" }]);
  });

  test("is left as it is by a write that changes nothing, and rewritten by one that does", async ({
    tmp,
  }) => {
    const scope = roots("project", tmp);
    const path = scope.lock;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    const same = await readLock(scope);
    await writeLock(scope, same);
    expect(await readFile(path, "utf8")).toBe(text);
    const lint = same.artifacts.lint as LockArtifact;
    same.artifacts.lint = { ...lint, version: "0.2.0" };
    await writeLock(scope, same);
    const written = await readFile(path, "utf8");
    // `harness:` and the earlier ids beside `target:`, so aireg 0.1 still reads it.
    expect(written).toContain("origin:\n      target: claude-code\n      harness: claude\n");
    expect(written).toContain(
      "- target: claude-code\n        harness: claude\n        path: .claude/skills/lint\n",
    );
    expect(written).toContain(
      "- target: universal\n        harness: agents\n        path: .agents/skills/lint\n",
    );
    expect(written).toContain("version: 1\n");
  });
});

describe("config entries", () => {
  const receipt = {
    target: "claude-code",
    file: ".mcp.json",
    format: "json" as const,
    at: ["mcpServers", "issue-tracker"],
    digest: "d".repeat(64),
  };

  test("refuses a row whose entry it cannot read, or that leaves the project", () => {
    const value = lock();
    value.artifacts.lint = { ...(value.artifacts.lint as LockArtifact), entries: [receipt] };
    const text = formatLock(value);
    expect(() => parseLock(text.replace("format: json", "format: ini"))).toThrow(LockError);
    expect(() => parseLock(text.replace("file: .mcp.json", "file: ../.mcp.json"))).toThrow(
      LockError,
    );
  });
});

describe("lock version", () => {
  test("refuses a lock a newer aireg wrote, and says how to read it", () => {
    const ahead = formatLock(lock()).replace("version: 1", "version: 99");
    expect(() => parseLock(ahead)).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("version 99"),
        hint: expect.stringContaining("aireg self update"),
      }),
    );
  });
});

const at = (lock: string) => ({ scope: "project" as const, lock });

describe("names that reach a prototype", () => {
  test("are only ever keys", async ({ tmp }) => {
    const path = join(tmp, "manifest.lock.yml");
    const row = (name: string) =>
      `  ${name}:\n    registry: kit\n    name: ${name}\n    kind: skill\n`;
    await writeFile(
      path,
      `version: ${LOCK_VERSION}\nregistries:\n  kit: {source: x, adapter: git, key: k}\nartifacts:\n${row("__proto__")}${row("prototype")}`,
    );
    const read = await readLock(at(path));
    expect(Object.keys(read.artifacts).sort()).toEqual(["__proto__", "prototype"]);
    expect(read.artifacts.constructor).toBeUndefined();
    expect(emptyLock().artifacts.constructor).toBeUndefined();
    const again = parseLock(formatLock(read)).artifacts;
    expect(Object.values(again).map((row) => row.name)).toEqual(["__proto__", "prototype"]);
  });
});
