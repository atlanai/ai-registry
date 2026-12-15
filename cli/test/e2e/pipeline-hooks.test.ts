import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { emptyRegistryConfig } from "#core/config/model.ts";
import { formatConfig } from "#core/config/parse.ts";
import { registry } from "#test/kit/builders/registry.ts";
import { test as base } from "#test/kit/fixtures.ts";

const test = base.extend("kit", async ({ home, tmp }) => {
  await mkdir(join(home.aireg, "hooks"), { recursive: true, mode: 0o700 });
  return registry(join(tmp, "kit")).skill("kit/lint@1.0.0", { description: "Lint it." }).write();
});

describe("pipeline hooks on the real CLI", () => {
  test("reports a preConnect handler that rejects registry show as invalid", async ({
    aireg,
    home: { aireg: toolHome },
    kit,
  }) => {
    await writeFile(
      join(toolHome, "hooks", "gate.mjs"),
      "export default () => { throw new Error('blocked'); };\n",
      "utf8",
    );
    await writeFile(
      join(toolHome, "config.yml"),
      formatConfig({
        ...emptyRegistryConfig(),
        hooks: [{ id: "gate", stage: "preConnect", handler: "hooks/gate.mjs" }],
      }),
      "utf8",
    );

    const ran = await aireg(["registry", "show", kit, "--json"], { cwd: kit });
    expect(ran.code).not.toBe(0);
    expect(JSON.parse(ran.stdout)).toEqual({
      ok: false,
      error: { code: "invalid", message: "gate rejected preConnect: blocked", adapter: "hooks" },
    });
  }, 30_000);
});
