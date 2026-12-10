import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Fails any import that resolves into node_modules, as on the release runner, which installs nothing.
const NO_PACKAGES = `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (resolved.url.includes("/node_modules/")) {
      throw new Error("imports a package: " + specifier + " from " + context.parentURL);
    }
    return resolved;
  },
});
`)}`;

test("loads with only Node built-ins and this repository, as the release job runs it", () => {
  const run = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--import", NO_PACKAGES, "packaging/main.ts"],
    { cwd: ROOT, encoding: "utf8" },
  );
  expect(run.stderr).not.toContain("imports a package");
  expect(run.stderr).toContain("usage: packaging/main.ts");
});
