import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { trimCapture } from "./sink.ts";

// A process appending while the capture is copied, which the copy alone would drop.
vi.mock("node:fs", async (actual) => {
  const real = await actual<typeof import("node:fs")>();
  return {
    ...real,
    copyFileSync: vi.fn((from: string, to: string) => {
      real.copyFileSync(from, to);
      real.appendFileSync(from, "written during the copy\n");
    }),
  };
});

test("keeps what was appended while the capture was being copied", ({ tmp }) => {
  const path = join(tmp, "daemon-stderr.log");
  writeFileSync(path, "x".repeat(101));
  trimCapture(path, 100);
  appendFileSync(path, "after\n");
  expect(readFileSync(`${path}.1`, "utf8")).toBe(`${"x".repeat(101)}written during the copy\n`);
  expect(readFileSync(path, "utf8")).toBe("after\n");
});
