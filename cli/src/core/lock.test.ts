import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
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
});

describe("parseLock", () => {
  test("refuses a lock it cannot read rather than reading it as empty", () => {
    // Read as empty, the next install would overwrite every edit the lock protects.
    expect(() => parseLock(`<<<<<<< HEAD\n${formatLock(lock())}`)).toThrow(/merge conflict/);
    expect(() => parseLock("version: 1\nartifacts: [\n")).toThrow(LockError);
    expect(() => parseLock("[]")).toThrow(LockError);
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
