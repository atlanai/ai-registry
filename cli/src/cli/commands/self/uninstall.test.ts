import { beforeEach, describe, expect, vi } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { stopEverything } from "./uninstall.ts";

// Never the real service manager or daemon, which depend on this machine.
const machine = vi.hoisted(() => ({
  changed: false as boolean | undefined,
  stopped: 0,
}));

vi.mock("#daemon/process/lifecycle.ts", () => ({
  stopDaemon: async () => {
    machine.stopped += 1;
  },
}));

vi.mock("#daemon/autostart/index.ts", () => ({
  disableAutostart: async () =>
    machine.changed === undefined ? undefined : { changed: machine.changed },
}));

beforeEach(() => {
  Object.assign(machine, { changed: false, stopped: 0 });
});

describe("stopEverything", () => {
  test("turns autostart off, then stops a daemon started by hand", async () => {
    machine.changed = true;
    expect(await stopEverything()).toEqual({ autostart: true });
    expect(machine.stopped).toBe(1);
  });

  test("says autostart did not change where it was off or unsupported", async () => {
    expect(await stopEverything()).toEqual({ autostart: false });
    machine.changed = undefined;
    expect(await stopEverything()).toEqual({ autostart: false });
    expect(machine.stopped).toBe(2);
  });
});
