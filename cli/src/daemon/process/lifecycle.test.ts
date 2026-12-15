import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { daemonEnv } from "./lifecycle.ts";

describe("daemonEnv", () => {
  test("drops every registry token in any case, so one command's token never outlives that command", () => {
    const env = {
      AIREG_TOKEN_ACME: "synthetic-token",
      AIREG_TOKEN_ACME_PROD: "synthetic-token",
      aireg_token_kit: "synthetic-token",
      AIREG_HOME: "/tmp/home",
    };
    expect(daemonEnv(env)).toEqual({ AIREG_HOME: "/tmp/home" });
  });
});
