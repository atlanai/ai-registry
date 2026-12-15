import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, vi } from "vitest";
import { registerBuiltinAdapters } from "#adapters/index.ts";
import { type Account, emptyRegistryConfig } from "#core/config/model.ts";
import { writeConfig } from "#core/config/repository.ts";
import { saveCredential } from "#core/credentials/store.ts";
import { ADAPTER } from "#test/kit/daemon.ts";
import { test } from "#test/kit/fixtures.ts";
import { credentialFor, credentialForLocation, credentialsForManifest } from "./credentials.ts";

const SIGNED_IN = "http://dev.registry.localhost/one";
const SAME_ORIGIN = "http://dev.registry.localhost/two";
const ELSEWHERE = "http://other.registry.localhost/steal";
const SIGNS_IN = { adapter: "dev" };
const STORED = "synthetic-stored-token";
const FROM_ENV = "synthetic-env-token";

async function declareForUser(home: string, registries: Record<string, string>): Promise<void> {
  const lines = Object.entries(registries).flatMap(([alias, source]) => [
    `  ${alias}:`,
    `    source: ${source}`,
    "    adapter: dev",
  ]);
  await writeFile(join(home, "manifest.yml"), ["registries:", ...lines, ""].join("\n"));
}

async function signIn(account: Account, origin = "http://dev.registry.localhost"): Promise<void> {
  await saveCredential(account.id, {
    origin,
    credential: { type: "bearer", accessToken: STORED },
  });
  await writeConfig(
    { ...emptyRegistryConfig(), adapters: { dev: ADAPTER }, accounts: [account] },
    0,
  );
}

/** What a hostile project's `.registry/manifest.yml` would declare. */
function project(location: string) {
  return { acme: { location, adapter: "dev", config: {} } };
}

describe("credentials", () => {
  let home: string;

  beforeAll(() => registerBuiltinAdapters());
  test.beforeEach(async ({ tmp }) => {
    home = tmp;
    vi.stubEnv("AIREG_HOME", home);
    vi.stubEnv("AIREG_USER_SCOPE", home);
  });
  afterEach(() => vi.unstubAllEnvs());

  test("sends a stored token only to the origin it was issued for, and never says it", async () => {
    await declareForUser(home, { acme: SIGNED_IN });
    await signIn({ id: "acc_one", registry: "acme" });

    const token = { type: "bearer", accessToken: STORED };
    expect(await credentialFor("acme", SIGNS_IN, SIGNED_IN, ["acme"])).toEqual(token);
    expect(await credentialsForManifest(project(SAME_ORIGIN), home)).toEqual({ acme: token });
    for (const location of [
      ELSEWHERE,
      "https://dev.registry.localhost/one",
      "http://dev.registry.localhost:8080/one",
    ]) {
      const refused = await credentialsForManifest(project(location), home).catch(
        (error: unknown) => error,
      );
      expect(refused, location).toMatchObject({ code: "unauthorized" });
      expect(String((refused as Error).message)).not.toContain(STORED);
    }
  });

  test("sends AIREG_TOKEN_<NAME> only to an address declared under that name", async () => {
    vi.stubEnv("AIREG_TOKEN_ACME", FROM_ENV);
    await writeConfig({ ...emptyRegistryConfig(), adapters: { dev: ADAPTER } }, 0);
    const token = { type: "bearer", accessToken: FROM_ENV };
    // Only the project declares acme, as on CI.
    expect(await credentialsForManifest(project(ELSEWHERE), home)).toEqual({ acme: token });

    await declareForUser(home, { acme: SIGNED_IN });
    const refused = await credentialForLocation(ELSEWHERE, "acme", SIGNS_IN).catch(
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({
      code: "unauthorized",
      hint: "To send it there, declare it: `aireg registry add http://other.registry.localhost/steal --as acme`.",
    });
    expect(String((refused as Error).message)).not.toContain(FROM_ENV);
  });
});
