import { join } from "node:path";
import { describe, expect } from "vitest";
import { registry } from "#test/kit/builders/registry.ts";
import { type Aireg, fileTest as test } from "#test/kit/fixtures.ts";

let aireg: Aireg;
let market: string;

/** `review` at 0.1.0 and 0.1.1, the newer yanked when the test says. */
async function publish(withdraw: { yanked?: boolean } = {}): Promise<void> {
  const built = registry(market, { name: "acme", slug: "acme" })
    .skill("eng/review@0.1.0", { body: "review 0.1.0\n" })
    .skill("eng/review@0.1.1", { body: "review 0.1.1\n" });
  if (withdraw.yanked === true) built.yank("eng/review@0.1.1", "broke reviews");
  await built.write();
}

test.beforeAll(async ({ aireg: run, tmp }) => {
  [aireg, market] = [run, join(tmp, "market")];
  await publish();
  expect((await aireg(["init", "-y", "--for", "claude-code"])).code).toBe(0);
  expect((await aireg(["registry", "add", market, "--as", "acme"])).code).toBe(0);
  expect((await aireg(["add", "acme/eng/skill/review", "-y"])).code).toBe(0);
});

describe("outdated, once the registry withdraws an installed version", () => {
  test("says update rolls back a yanked version, not that everything is up to date", async () => {
    await publish({ yanked: true });
    const outdated = await aireg(["outdated"]);
    expect(outdated.code, outdated.stderr).toBe(0);
    expect(outdated.stderr).toContain(
      "Registry acme no longer serves review 0.1.1, so `aireg update` rolls it back to 0.1.0.",
    );
    expect(outdated.stdout).not.toContain("Everything is up to date.");
    const updated = await aireg(["update", "-y"]);
    expect(updated.stdout).toContain("Rolled back review 0.1.1 → 0.1.0.");
    expect((await aireg(["outdated"])).stdout).toContain("Everything is up to date.");
  });
});
