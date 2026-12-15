import { describe, expect, test } from "vitest";
import { isDaemonProcess } from "./process-info.ts";

describe("isDaemonProcess", () => {
  test("never asks about a pid that is not a plain positive integer", async () => {
    expect(await isDaemonProcess(-1)).toBe(false);
    expect(await isDaemonProcess(1.5)).toBe(false);
  });
});
