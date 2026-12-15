import { expect, test } from "vitest";
import { gitEnv, transportEnv } from "./env.ts";

// An https remote must not redirect to plain http; only a loopback http remote may use it.
test.each([
  [undefined, "https:ssh:file"],
  ["https://example.com/acme/kit.git", "https:ssh:file"],
  ["http://127.0.0.1:8080/acme/kit.git", "https:ssh:file:http"],
])("lets git reach %s over only %s", (remote, allowed) => {
  const env = remote === undefined ? gitEnv() : gitEnv(transportEnv(remote));
  expect(env.GIT_ALLOW_PROTOCOL).toBe(allowed);
});
