import { describe, expect, test } from "vitest";
import { AdapterError } from "./errors.ts";
import { backoffMs, type RetryOptions, retrying } from "./retry.ts";

const busy = (retryAfterMs?: number) =>
  new AdapterError("test", "unavailable", "busy", { retryAfterMs });
const missing = () => new AdapterError("test", "not_found", "missing");

/** Fails with each error in turn, then answers; records the waits instead of waiting. */
function scripted(errors: Error[], options: Partial<RetryOptions> = {}) {
  const waits: number[] = [];
  let tries = 0;
  const result = retrying(
    async () => {
      tries += 1;
      const error = errors.shift();
      if (error !== undefined) throw error;
      return "answered";
    },
    {
      retries: 3,
      transient: (error) => error instanceof AdapterError && error.failure === "unavailable",
      wait: async (ms) => {
        waits.push(ms);
      },
      random: () => 0.5,
      ...options,
    },
  );
  return { result, waits, tries: () => tries };
}

describe("retrying", () => {
  test("tries again after a transient failure", async () => {
    const run = scripted([busy(), busy()]);
    await expect(run.result).resolves.toBe("answered");
    expect(run.tries()).toBe(3);
    expect(run.waits).toEqual([backoffMs(0, () => 0.5), backoffMs(1, () => 0.5)]);
  });

  test("never retries a failure another try cannot fix", async () => {
    const run = scripted([missing()]);
    await expect(run.result).rejects.toMatchObject({ failure: "not_found" });
    expect(run.tries()).toBe(1);
  });

  test("gives up after its retries with the last failure", async () => {
    const run = scripted([busy(), busy(), busy(), busy(), busy()], { retries: 2 });
    await expect(run.result).rejects.toMatchObject({ failure: "unavailable" });
    expect(run.tries()).toBe(3);
  });

  test("waits as long as the server asks, within a cap", async () => {
    const run = scripted([busy(1_500)]);
    await expect(run.result).resolves.toBe("answered");
    expect(run.waits).toEqual([1_500]);

    const long = scripted([busy(60_000)]);
    await expect(long.result).rejects.toMatchObject({ failure: "unavailable" });
    expect(long.tries()).toBe(1);
  });

  test("starts no try the deadline would cut short", async () => {
    const run = scripted([busy()], { deadline: Date.now() + 10 });
    await expect(run.result).rejects.toMatchObject({ failure: "unavailable" });
    expect(run.tries()).toBe(1);
  });

  test("stops once the caller aborts", async () => {
    const controller = new AbortController();
    controller.abort();
    const run = scripted([busy()], { signal: controller.signal });
    await expect(run.result).rejects.toMatchObject({ failure: "unavailable" });
    expect(run.tries()).toBe(1);
  });

  test("stops waiting when the caller aborts mid-wait", async () => {
    const controller = new AbortController();
    let tries = 0;
    const result = retrying(
      async () => {
        tries += 1;
        setTimeout(() => controller.abort(), 5);
        throw busy();
      },
      { retries: 3, transient: () => true, signal: controller.signal, random: () => 1 },
    );
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(tries).toBe(1);
  });
});

describe("backoffMs", () => {
  test("doubles each retry, jittered over the upper half", () => {
    expect([0, 1, 2].map((retry) => backoffMs(retry, () => 0))).toEqual([125, 250, 500]);
    expect([0, 1, 2].map((retry) => backoffMs(retry, () => 1))).toEqual([250, 500, 1_000]);
  });
});
