import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, vi } from "vitest";
import type { Credential } from "#adapter/index.ts";
import { emptyRegistryConfig } from "#core/config/model.ts";
import { readConfig, writeConfig } from "#core/config/repository.ts";
import { readCredential, saveCredential } from "#core/credentials/store.ts";
import { ErrorCode } from "#core/errors.ts";
import { readManifest } from "#core/manifest/repository.ts";
import { roots } from "#core/store/paths.ts";
import { test } from "#test/kit/fixtures.ts";
import { accountCredential, signIn } from "./service.ts";

const ENDPOINT = "https://registry.acme.example";

/** Refreshes slowly and counts each refresh token it spends, as a rotating server would. */
async function rotating(home: string): Promise<string> {
  const module = join(home, "rotating.mjs");
  const spent = join(home, "spent");
  const revoked = join(home, "revoked");
  await writeFile(
    module,
    `import { appendFile } from "node:fs/promises";
export default {
  id: "rotating", displayName: "Rotating", protocol: 1, artifactKinds: ["skill"],
  dispatch: { hosts: ["registry.acme.example"] },
  capabilities: { pinsSource: false, auth: true },
  auth: {
    address: ${JSON.stringify(ENDPOINT)},
    login: async ({ oauth, token }) => ({
      credential: oauth ?? { type: "bearer", accessToken: token ?? "unused" },
      ...(token?.startsWith("org:")
        ? { registry: { name: token.slice(4), config: { org: "id-" + token.slice(4) } } }
        : {}),
    }),
    revoke: async (endpoint, credential) => {
      await appendFile(${JSON.stringify(revoked)}, credential.refreshToken + "\\n");
    },
    refresh: async (endpoint, credential) => {
      await appendFile(${JSON.stringify(spent)}, credential.refreshToken + "\\n");
      await new Promise((resolve) => setTimeout(resolve, 200));
      const next = Number(credential.refreshToken.slice(1)) + 1;
      return { type: "bearer", accessToken: "a" + next, refreshToken: "r" + next, expiresAtMs: Date.now() + 900_000 };
    },
  },
  connect: async () => ({ resolve: async () => ({ artifacts: [] }), fetch: async () => new Uint8Array(), close: async () => {} }),
};
`,
  );
  return module;
}

const signal = new AbortController().signal;

/** A home declaring `acme` on the rotating adapter, its account signed in with `stored`. */
async function signedIn(
  tmp: string,
  stored: Credential,
): Promise<{ id: string; registry: string }> {
  vi.stubEnv("AIREG_HOME", tmp);
  vi.stubEnv("AIREG_USER_SCOPE", tmp);
  const account = { id: "acc_one", registry: "acme" };
  await writeFile(
    join(tmp, "manifest.yml"),
    `registries:\n  acme:\n    source: ${ENDPOINT}\n    adapter: rotating\n`,
  );
  await writeConfig(
    { ...emptyRegistryConfig(), adapters: { rotating: await rotating(tmp) }, accounts: [account] },
    0,
  );
  await saveCredential(account.id, { origin: ENDPOINT, credential: stored });
  return account;
}

async function revoked(tmp: string): Promise<string[]> {
  const text = await readFile(join(tmp, "revoked"), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean);
}

describe("account sign-in", () => {
  afterEach(() => vi.unstubAllEnvs());

  test("ends a session a new sign-in replaces, never an operator's token", async ({ tmp }) => {
    await signedIn(tmp, { type: "bearer", accessToken: "operator-1" });
    const login = (refreshToken: string) =>
      signIn(
        { registry: "acme" },
        { oauth: { type: "bearer", accessToken: `a-${refreshToken}`, refreshToken } },
        signal,
      );
    await login("r1");
    expect(await revoked(tmp)).toEqual([]);
    await login("r2");
    expect(await revoked(tmp)).toEqual(["r1"]);
  });

  test("spends a refresh token once when two callers refresh at the same time", async ({ tmp }) => {
    const account = await signedIn(tmp, {
      type: "bearer",
      accessToken: "a1",
      refreshToken: "r1",
      expiresAtMs: 0,
    });

    const both = await Promise.all([
      accountCredential(account, ENDPOINT, signal),
      accountCredential(account, ENDPOINT, signal),
    ]);

    expect(
      both.map((credential) => credential.type === "bearer" && credential.accessToken),
    ).toEqual(["a2", "a2"]);
    expect(await readFile(join(tmp, "spent"), "utf8")).toBe("r1\n");
    expect((await readCredential(account.id))?.credential).toMatchObject({ refreshToken: "r2" });
  });
});

/** A home with the adapter installed and only `registries` declared. */
async function installed(tmp: string, registries = ""): Promise<void> {
  vi.stubEnv("AIREG_HOME", tmp);
  vi.stubEnv("AIREG_USER_SCOPE", tmp);
  await writeFile(join(tmp, "manifest.yml"), `registries:${registries || " {}"}\n`);
  await writeConfig({ ...emptyRegistryConfig(), adapters: { rotating: await rotating(tmp) } }, 0);
}

const declaredHere = async () => (await readManifest(roots("user", "").manifest)).registries;

describe("a sign-in that names an adapter", () => {
  afterEach(() => vi.unstubAllEnvs());

  const login = (token: string) => signIn({ registry: "rotating" }, { token }, signal);

  test("declares what was signed in to under its own name, once", async ({ tmp }) => {
    await installed(tmp);
    const first = await login("org:acme-X1");
    expect(first).toMatchObject({ created: true, account: { registry: "acme-X1" } });
    expect(await declaredHere()).toEqual({
      "acme-X1": { location: ENDPOINT, adapter: "rotating", config: { org: "id-acme-X1" } },
    });

    const again = await login("org:acme-X1");
    expect(again).toMatchObject({ created: false, account: { id: first.account.id } });

    await login("org:beta");
    expect(Object.keys(await declaredHere()).sort()).toEqual(["acme-X1", "beta"]);
    expect((await readConfig()).accounts).toHaveLength(2);
  });

  test("keeps the name and config of a registry already declared for it", async ({ tmp }) => {
    const work = `\n  work:\n    source: ${ENDPOINT}\n    adapter: rotating\n    config:\n      org: id-acme\n      channel: stable`;
    await installed(tmp, work);
    expect((await login("org:acme")).account.registry).toBe("work");
    expect(await declaredHere()).toMatchObject({
      work: { config: { org: "id-acme", channel: "stable" } },
    });
    expect(Object.keys(await declaredHere())).toEqual(["work"]);
  });

  test("numbers a name another registry has", async ({ tmp }) => {
    await installed(tmp, "\n  Acme:\n    source: https://other.acme.example");
    expect((await login("org:acme")).account.registry).toBe("acme-2");
  });

  test("goes by the adapter's id when the sign-in names no registry", async ({ tmp }) => {
    await installed(tmp);
    expect((await login("plain")).account.registry).toBe("rotating");
    expect((await login("plain")).created).toBe(false);
  });

  test("says how to add a name that is neither", async ({ tmp }) => {
    await installed(tmp);
    await expect(signIn({ registry: "nowhere" }, {}, signal)).rejects.toMatchObject({
      code: ErrorCode.NotFound,
      hint: expect.stringContaining("aireg adapter install nowhere"),
    });
    expect(await declaredHere()).toEqual({});
  });
});
