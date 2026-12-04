import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { type Artifact, buildEnvelope, type SourceHandle } from "#adapter/index.ts";
import { test } from "#test/kit/fixtures.ts";
import { materialize } from "./materialize.ts";

const marks = vi.hoisted(() => ({ failNext: false, code: "ENOENT" }));

// The sweep taking the staged copy between the check and the mark: the mark fails once.
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  return {
    ...real,
    lutimes: vi.fn(async (...args: Parameters<typeof real.lutimes>) => {
      if (marks.failNext) {
        marks.failNext = false;
        throw Object.assign(new Error("mark failed"), { code: marks.code });
      }
      return real.lutimes(...args);
    }),
  };
});

test("fetches a staged copy again when it cannot be marked used", async ({ tmp }) => {
  const bytes = new TextEncoder().encode("contents of SKILL.md");
  const skill: Artifact = {
    id: "s1",
    kind: "skill",
    envelope: buildEnvelope({
      kind: "skill",
      metadata: { name: "lint" },
      files: [
        {
          path: "SKILL.md",
          digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          size: bytes.byteLength,
        },
      ],
    }),
    files: [{ path: "SKILL.md", locator: "SKILL.md", executable: false }],
  };
  const fetched: string[] = [];
  const source = {
    fetch: async (_artifact: Artifact, ref: { path: string }) => {
      fetched.push(ref.path);
      return bytes;
    },
    resolve: async () => ({ artifacts: [] }),
    close: async () => {},
  } as unknown as SourceHandle;
  const into = (contentId: string) => join(tmp, "staging", contentId.replace(/^sha256:/, ""));

  await materialize("test", source, skill, { into });
  await materialize("test", source, skill, { into });
  expect(fetched).toEqual(["SKILL.md"]);
  marks.failNext = true;
  await materialize("test", source, skill, { into });
  expect(fetched).toEqual(["SKILL.md", "SKILL.md"]);
  // A copy it may not mark, another user's or a read-only one, is still verified and read.
  marks.failNext = true;
  marks.code = "EROFS";
  await materialize("test", source, skill, { into });
  expect(fetched).toEqual(["SKILL.md", "SKILL.md"]);
});
