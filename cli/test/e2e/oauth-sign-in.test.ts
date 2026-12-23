import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { test as base } from "#test/kit/fixtures.ts";

const ORIGIN = "https://registry.acme.example";

/** A sign-in server that signs anyone in, and an adapter that sends `auth login` to it. */
const test = base.extend("signInServer", async ({ home: { dir: home, aireg } }, { onCleanup }) => {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/oauth/token`,
          authorization_response_iss_parameter_supported: true,
        }),
      );
      return;
    }
    if (url.pathname === "/oauth/authorize") {
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      back.searchParams.set("code", "code-1");
      back.searchParams.set("iss", issuer);
      response.writeHead(302, { location: back.href }).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({ access_token: "session-1", refresh_token: "refresh-1", expires_in: 900 }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onCleanup(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const adapter = join(home, "acme.mjs");
  await mkdir(aireg, { recursive: true, mode: 0o700 });
  await writeFile(
    adapter,
    `export default {
  id: "acme", displayName: "Acme", protocol: 1, artifactKinds: ["skill"],
  dispatch: { hosts: ["registry.acme.example"] },
  capabilities: { pinsSource: false, auth: true },
  auth: {
    address: ${JSON.stringify(ORIGIN)},
    oauth: (endpoint, config) => ({ issuer: ${JSON.stringify(issuer)}, clientId: "client-" + config.org }),
    login: async ({ oauth, config }) => ({
      credential: { ...oauth, accessToken: oauth.accessToken + "@" + config.org },
      identity: { name: "jane@acme.example" },
      registry: { name: "acme-team", config: { org: "team" } },
    }),
  },
  connect: async () => ({
    resolve: async () => ({ artifacts: [] }),
    fetch: async () => new Uint8Array(),
    close: async () => {},
  }),
};
`,
  );
  await writeFile(
    join(aireg, "config.yml"),
    `schemaVersion: 1\nrevision: 0\nadapters:\n  acme: ${adapter}\naccounts: []\njobs: []\n`,
  );
  // Stands in for the person: follows the sign-in page's redirect back to aireg.
  const browser = join(home, "browser-open.mjs");
  await writeFile(browser, "#!/usr/bin/env node\nawait fetch(process.argv[2]);\n");
  await chmod(browser, 0o755);
  return { browser };
});

describe("auth login through OAuth", () => {
  test.skipIf(process.platform === "win32")(
    "stores the adapter's credential from an OAuth sign-in, refresh token included",
    async ({ aireg, home, signInServer }) => {
      const added = await aireg([
        "registry",
        "add",
        `${ORIGIN}/team`,
        "--as",
        "acme",
        "--adapter",
        "acme",
        "--config",
        "org=acme",
        "-g",
      ]);
      expect(added.code, added.stderr).toBe(0);

      const env = { CI: "", BROWSER: signInServer.browser };
      const login = await aireg(["auth", "login", "acme"], { env });
      expect(login.code, login.stderr).toBe(0);
      expect(login.stderr).toMatch(/Opening http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?/);
      expect(login.stderr).toContain("client_id=client-acme");
      expect(login.stdout).toContain("Signed in to acme");

      const stored = JSON.parse(await readFile(join(home.aireg, "credentials.json"), "utf8"));
      expect(Object.values(stored.credentials)).toEqual([
        {
          origin: ORIGIN,
          type: "bearer",
          access_token: "session-1@acme",
          refresh_token: "refresh-1",
          expires_at: expect.any(String),
        },
      ]);
    },
  );

  test.skipIf(process.platform === "win32")(
    "declares the registry signed in to when nothing is declared, named or not",
    async ({ aireg, home, signInServer }) => {
      const env = { CI: "", BROWSER: signInServer.browser };
      const login = await aireg(["auth", "login"], { env });
      expect(login.code, login.stderr).toBe(0);
      expect(login.stdout).toContain(`Signed in to acme-team at ${ORIGIN} as jane@acme.example.`);

      const again = await aireg(["auth", "login", "acme", "--json"], { env });
      expect(again.code, again.stderr).toBe(0);
      expect(JSON.parse(again.stdout).data.account.registry).toBe("acme-team");
      const manifest = await readFile(join(home.scope, "manifest.yml"), "utf8");
      expect(manifest.match(/source:/g)).toHaveLength(1);
      expect(manifest).toContain("org: team");
    },
  );
});
