import { hostname, userInfo } from "node:os";
import { describe, expect, test } from "vitest";
import { userAgent } from "./user-agent.ts";

describe("userAgent", () => {
  test("names aireg, the platform and the runtime as RFC 9110 product tokens", () => {
    expect(userAgent("1.2.3", "darwin", "arm64", { node: "24.11.0" })).toBe(
      "aireg/1.2.3 (darwin; arm64) node/24.11.0",
    );
  });

  test("names Bun rather than the Node version it emulates", () => {
    expect(userAgent("1.2.3", "linux", "x64", { node: "24.3.0", bun: "1.3.2" })).toBe(
      "aireg/1.2.3 (linux; x64) bun/1.3.2",
    );
  });

  test("describes this process, and nothing about who runs it or where", () => {
    const agent = userAgent();
    expect(agent).toMatch(/^aireg\/\S+ \([a-z0-9]+; [a-z0-9]+\) (node|bun)\/\S+$/);
    expect(agent).toContain(`(${process.platform}; ${process.arch})`);
    for (const personal of [hostname(), userInfo().username, process.cwd()]) {
      expect(agent).not.toContain(personal);
    }
  });
});
