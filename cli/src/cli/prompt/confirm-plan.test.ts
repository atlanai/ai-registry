import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import type { Plan } from "#core/plan/model.ts";
import { Printer } from "#core/term/printer.ts";
import { emptyPlan } from "#test/kit/builders/plan.ts";
import { confirmPlan } from "./confirm-plan.ts";

class FakeInput extends PassThrough {
  isTTY = false;
  setRawMode(): this {
    return this;
  }
}

describe("confirmPlan", () => {
  test("starts on No when the plan deletes local edits", async () => {
    const plan: Plan = {
      ...emptyPlan(),
      actions: [{ kind: "unlink", name: "a", to: "/t", edited: true }],
    };
    const input = new FakeInput();
    const frames: string[] = [];
    const io = {
      input: input as unknown as NodeJS.ReadStream,
      output: { write: (chunk: string) => frames.push(chunk), columns: 80, rows: 40 },
    };
    const printer = new Printer({ err: { write: () => true, isTTY: false }, env: {} });
    const run = confirmPlan({ io, printer, blocked: undefined }, plan, {});
    // The key has to arrive after the prompt has subscribed to it.
    await new Promise((resolve) => setImmediate(resolve));
    input.write("\r");
    expect(await run).toBe(false);
    expect(frames.join("")).toContain("has local edits");
  });
});
