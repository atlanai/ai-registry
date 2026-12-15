import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, vi } from "vitest";
import { AdapterError } from "#adapter/index.ts";
import type { PipelineHook } from "#core/config/hook-stages.ts";
import { emptyRegistryConfig } from "#core/config/model.ts";
import { formatConfig } from "#core/config/parse.ts";
import { test } from "#test/kit/fixtures.ts";
import { runPipelineHooks } from "./run.ts";

let home: string;

async function writeHome(hooks: readonly PipelineHook[], handlers: Record<string, string>) {
  await mkdir(join(home, "hooks"), { recursive: true });
  await writeFile(
    join(home, "config.yml"),
    formatConfig({ ...emptyRegistryConfig(), hooks }),
    "utf8",
  );
  for (const [name, body] of Object.entries(handlers)) {
    await writeFile(join(home, "hooks", name), body, "utf8");
  }
}

test.beforeEach(async ({ tmp }) => {
  home = tmp;
  vi.stubEnv("AIREG_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runPipelineHooks", () => {
  test("mints HOOK_REJECTED when the handler throws or lives outside the home", async () => {
    await writeHome([{ id: "gate", stage: "preConnect", handler: "hooks/gate.mjs" }], {
      "gate.mjs": "export default () => { throw new Error('blocked'); };\n",
    });
    await expect(runPipelineHooks("preConnect", { alias: "kit" })).rejects.toMatchObject({
      name: "AdapterError",
      adapter: "hooks",
      failure: "invalid",
      problem: { code: "HOOK_REJECTED" },
    });

    await writeFile(
      join(home, "config.yml"),
      formatConfig({
        ...emptyRegistryConfig(),
        hooks: [{ id: "out", stage: "preConnect", handler: "/tmp/evil.mjs" }],
      }),
      "utf8",
    );
    await expect(runPipelineHooks("preConnect")).rejects.toBeInstanceOf(AdapterError);
  });
});
