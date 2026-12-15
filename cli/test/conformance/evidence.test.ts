import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { resolveTargets } from "#core/target/table.ts";
import { BUILTIN_TARGETS } from "#targets/index.ts";
import { testRoot } from "#test/kit/temp.ts";

// A shared folder is no program of its own, so nothing could load what is placed there.
const TOOLS = BUILTIN_TARGETS.filter((target) => target.category !== "shared-folder");

// The JSON twin proves a target file can say all a built-in target does.
test("every coding agent has an EVIDENCE.md, a conformance test and a JSON twin that resolves to it", async () => {
  const home = await mkdtemp(join(testRoot(), "evidence-"));
  try {
    for (const { id } of TOOLS) {
      const files = [
        join(import.meta.dirname, id, "EVIDENCE.md"),
        join(import.meta.dirname, `${id}.test.ts`),
        join(import.meta.dirname, "..", "fixtures", "targets", `${id}.json`),
      ];
      expect(files.filter((file) => !existsSync(file))).toEqual([]);

      const env = { HOME: home, AIREG_HOME: join(home, id) };
      const builtIn = resolveTargets(env)[id];
      await mkdir(join(env.AIREG_HOME, "targets"), { recursive: true });
      await copyFile(files[2] as string, join(env.AIREG_HOME, "targets", `${id}.json`));
      expect({ ...resolveTargets(env)[id], origin: "built-in" }, id).toEqual(builtIn);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
