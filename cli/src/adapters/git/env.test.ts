import { describe, expect, test } from "vitest";
import { gitEnv, transportEnv } from "./env.ts";

describe("the protocols git may use", () => {
  test("leave out plain http, so an https remote cannot redirect to it", () => {
    expect(gitEnv().GIT_ALLOW_PROTOCOL).toBe("https:ssh:file");
    expect(gitEnv(transportEnv("https://example.com/acme/kit.git")).GIT_ALLOW_PROTOCOL).toBe(
      "https:ssh:file",
    );
  });
});
