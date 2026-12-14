import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { executableFile } from "#core/product.ts";
import { applyDaemonAdapterUpdate } from "./adapter-update.ts";

describe("applyDaemonAdapterUpdate", () => {
  function hooks(updated: readonly string[], stopping = false) {
    return {
      stopping: () => stopping,
      drain: vi.fn(async () => () => {}),
      skip: () => false,
      current: "0.2.0",
      env: { AIREG_HOME: "/tmp/aireg-home" },
      close: vi.fn(async () => {}),
      start: vi.fn(async () => {}),
      update: vi.fn(async () => updated),
    };
  }

  test("restarts on the same version after an adapter update, so it loads", async () => {
    const next = hooks(["acme 1.1.0"]);
    expect(await applyDaemonAdapterUpdate(next)).toBe("replace");
    expect(next.start).toHaveBeenCalledWith(
      join("/tmp/aireg-home/cli/0.2.0", executableFile()),
      "0.2.0",
    );
  });

  test("stays up when nothing changed or it is already stopping", async () => {
    const idle = hooks([]);
    expect(await applyDaemonAdapterUpdate(idle)).toBe("skip");
    expect(idle.close).not.toHaveBeenCalled();
    expect(idle.drain).not.toHaveBeenCalled();

    const stopping = hooks(["acme 1.1.0"], true);
    expect(await applyDaemonAdapterUpdate(stopping)).toBe("skip");
    expect(stopping.update).not.toHaveBeenCalled();
  });

  test("drains the runs in flight before it restarts for an adapter update", async () => {
    const next = hooks(["acme 1.1.0"]);
    expect(await applyDaemonAdapterUpdate(next)).toBe("replace");
    expect(next.drain).toHaveBeenCalledOnce();
  });
});
