import { hostname, release, userInfo } from "node:os";
import { describe, expect, test } from "vitest";
import { userAgent } from "./user-agent.ts";

describe("userAgent", () => {
  test("names aireg, the platform and the runtime as RFC 9110 product tokens", () => {
    expect(userAgent("1.2.3", "darwin", "arm64", { node: "24.11.0" }, "25.6.0")).toBe(
      "aireg/1.2.3 (darwin 25.6.0; arm64) node/24.11.0",
    );
  });

  test("names Bun rather than the Node version it emulates", () => {
    expect(
      userAgent("1.2.3", "linux", "x64", { node: "24.3.0", bun: "1.3.2" }, "6.8.0-1015-aws"),
    ).toBe("aireg/1.2.3 (linux 6.8.0-1015-aws; x64) bun/1.3.2");
  });

  test("keeps an OS version from breaking the header, and drops one that is empty", () => {
    expect(userAgent("1.2.3", "linux", "x64", { node: "24.0.0" }, "6.1 (custom)\r\nX: y")).toBe(
      "aireg/1.2.3 (linux 6.1customXy; x64) node/24.0.0",
    );
    expect(userAgent("1.2.3", "win32", "x64", { node: "24.0.0" }, "")).toBe(
      "aireg/1.2.3 (win32; x64) node/24.0.0",
    );
  });

  test("describes this process, and nothing about who runs it or where", () => {
    const agent = userAgent();
    expect(agent).toMatch(/^aireg\/\S+ \([a-z0-9]+( \S+)?; [a-z0-9]+\) (node|bun)\/\S+$/);
    expect(agent).toContain(`(${process.platform} ${release()}; ${process.arch})`);
    for (const personal of [hostname(), userInfo().username, process.cwd()]) {
      expect(agent).not.toContain(personal);
    }
  });
});
