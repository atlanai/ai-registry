import { describe, expect, test } from "vitest";
import { memorySink } from "#test/kit/memory-sink.ts";
import { createLogger } from "./logger.ts";

/** Shaped like a GitHub token, built here so the source holds no token-shaped literal. */
const TOKEN = `ghp_${"0".repeat(36)}`;

function setup(level: Parameters<typeof createLogger>[0]["level"] = "debug") {
  const sink = memorySink();
  return { sink, logger: createLogger({ sink, level }) };
}

describe("createLogger", () => {
  test("redacts a token that reaches a field", () => {
    const { sink, logger } = setup();
    logger.info("calling", { authorization: `Bearer ${TOKEN}` });
    expect(JSON.stringify(sink.records[0])).not.toContain(TOKEN);
  });

  test("redacts a credential quoted in an error message", () => {
    const { sink, logger } = setup();
    logger.error("clone failed", {
      error: new Error(`fatal: unable to access 'https://x:${TOKEN}@github.com/a/b'`),
    });
    logger.error("request failed", {
      error: new Error(`rejected: Authorization: Bearer ${TOKEN}`),
    });
    expect(sink.records).toHaveLength(2);
    expect(JSON.stringify(sink.records)).not.toContain(TOKEN);
  });
});
