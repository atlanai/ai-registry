import { describe, expect, test, vi } from "vitest";
import type { ResolvedRelease } from "#self/release.ts";
import { applyDaemonCliUpdate, applyDaemonFollowInstalled } from "./cli-update.ts";

const home = { AIREG_HOME: "/tmp/aireg-home" };
const release: ResolvedRelease = {
  version: "0.2.0",
  minimumVersion: "0.1.0",
  plan: {
    kind: "manifest",
    url: "https://releases.example.com/aireg/artifacts/v0.2.0/aireg-darwin-arm64",
    name: "aireg-darwin-arm64",
    sha256: "0".repeat(64),
    size: 1,
  },
};

const resume = vi.fn();

function hooks(over: Partial<Parameters<typeof applyDaemonCliUpdate>[0]> = {}) {
  return {
    stopping: () => false,
    drain: vi.fn(async () => resume),
    skip: () => false,
    current: "0.0.9",
    env: home,
    close: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    probe: vi.fn(async () => release),
    install: vi.fn(async () => {}),
    ...over,
  };
}

describe("applyDaemonCliUpdate", () => {
  test("drains the runs in flight before it replaces, so a busy daemon still updates", async () => {
    const order: string[] = [];
    const next = hooks({
      drain: vi.fn(async () => {
        order.push("drain");
        return resume;
      }),
      close: vi.fn(async () => {
        order.push("close");
      }),
    });
    expect(await applyDaemonCliUpdate(next)).toBe("replace");
    expect(order).toEqual(["drain", "close"]);
  });
});

function follow(over: Partial<Parameters<typeof applyDaemonFollowInstalled>[0]> = {}) {
  return {
    stopping: () => false,
    drain: vi.fn(async () => resume),
    skip: () => false,
    current: "0.1.0",
    env: home,
    close: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    installed: vi.fn(async (): Promise<string | undefined> => "0.2.0"),
    ...over,
  };
}

describe("applyDaemonFollowInstalled", () => {
  test("never downgrades, and skips when nothing runnable is installed", async () => {
    for (const installed of ["0.1.0", "0.0.9", undefined]) {
      const next = follow({ installed: async () => installed });
      expect(await applyDaemonFollowInstalled(next)).toBe("skip");
      expect(next.start).not.toHaveBeenCalled();
    }
  });
});
