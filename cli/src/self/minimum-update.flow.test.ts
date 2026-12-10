import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, vi } from "vitest";
import { OlderCliError } from "#core/engines.ts";
import { sha256Hex } from "#core/fs/hash.ts";
import { releaseBinary } from "#core/product.ts";
import { versionBin, versionDir } from "#core/release/layout.ts";
import { canonicalPayload, type ReleaseManifest } from "#core/release/manifest.ts";
import { releasePlatform } from "#core/release/platform.ts";
import type { ReleaseStamp } from "#core/release/stamp.ts";
import { VERSION } from "#core/version.ts";
import { test } from "#test/kit/fixtures.ts";
import { capturedPrinter } from "#test/kit/printer.ts";
import { manifestDocument, RELEASE_ORIGIN, releaseSigner } from "#test/kit/release.ts";
import { installBinary, installedVersion } from "./install.ts";
import { installRelease, probeRelease, updateToRequired } from "./minimum-update.ts";

// The stamp is build-time only by design, so a test substitutes one here
// rather than the code growing an environment override to let it in.
const stub = vi.hoisted(() => ({ stamp: undefined as ReleaseStamp | undefined }));

vi.mock("#core/release/stamp.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#core/release/stamp.ts")>();
  return {
    ...actual,
    releaseStamp: (env?: NodeJS.ProcessEnv) => stub.stamp ?? actual.releaseStamp(env),
  };
});

const ORIGIN = RELEASE_ORIGIN;
const MANIFEST = `${ORIGIN}/channels/stable/manifest.json`;
const PLATFORM = releasePlatform();
if (PLATFORM === undefined) throw new Error(`no release platform for ${process.platform}`);
const BINARY = releaseBinary(PLATFORM);

beforeEach(() => {
  stub.stamp = undefined;
});

/** Stands in for the compiled executable; the flow only writes and hashes it. */
function executable(version: string): Uint8Array {
  return new TextEncoder().encode(`#!/bin/sh\necho "${version}"\n`);
}

/** The signed channel document, and the artifact bytes it vouches for. */
function channel(version: string, minimumVersion: string, binary: Uint8Array) {
  const keys = releaseSigner();
  const manifest: ReleaseManifest = {
    channel: "stable",
    version,
    minimumVersion,
    publishedAt: "2026-09-17T09:00:00.000Z",
    artifacts: [{ name: BINARY, sha256: sha256Hex(binary), size: binary.byteLength }],
  };
  const url = `${ORIGIN}/artifacts/v${version}/${BINARY}`;
  const document = manifestDocument(manifest, keys.sign(canonicalPayload(manifest)), url);
  return { keys, document };
}

function origin(document: unknown, artifact: Uint8Array): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url === MANIFEST) {
      return new Response(JSON.stringify(document), {
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith(`${ORIGIN}/artifacts/`)) return new Response(artifact, { status: 200 });
    return new Response("missing", { status: 404 });
  };
}

describe("minimum update from the signed channel", () => {
  test("installs the binary executable, and points current at it", async ({ tmp }) => {
    const binary = executable("0.2.0");
    const { keys, document } = channel("0.2.0", "0.1.0", binary);
    stub.stamp = keys.stamp;
    const $fetch = origin(document, binary);
    const home = tmp;
    const env = { AIREG_HOME: home };

    const found = await probeRelease(env, $fetch);
    expect(found?.minimumVersion).toBe("0.1.0");
    expect(found?.version).toBe("0.2.0");
    if (found === undefined) throw new Error("probe failed");

    await installRelease(found, env, $fetch);
    expect(await installedVersion(env)).toBe("0.2.0");

    const bin = versionBin("0.2.0", env);
    expect(await readFile(bin, "utf8")).toContain("0.2.0");
    // Placed executable, not left for a later chmod: the shim execs it directly.
    const mode = process.platform === "win32" ? 0o111 : (await stat(bin)).mode;
    expect(mode & 0o111).not.toBe(0);
  });

  test("aborts before writing anything when the binary fails its checksum", async ({ tmp }) => {
    const { keys, document } = channel("0.2.0", "0.1.0", executable("0.2.0"));
    stub.stamp = keys.stamp;
    // Signed for one set of bytes, served another of the same length: signature
    // and size both still pass, so only the per-artifact sha256 can catch it.
    const $fetch = origin(document, executable("0.2.1"));
    const home = tmp;
    const env = { AIREG_HOME: home };

    const found = await probeRelease(env, $fetch);
    if (found === undefined) throw new Error("probe failed");
    await expect(installRelease(found, env, $fetch)).rejects.toThrow(/failed its checksum/);
    await expect(stat(join(home, "cli", "0.2.0", "aireg"))).rejects.toThrow();
  });

  test("records the channel's answer for the next run's floor check", async ({ tmp }) => {
    const binary = executable("0.2.0");
    const { keys, document } = channel("0.2.0", "0.1.0", binary);
    stub.stamp = keys.stamp;
    const home = tmp;

    await probeRelease({ AIREG_HOME: home }, origin(document, binary));
    expect(JSON.parse(await readFile(join(home, "state", "update-check.json"), "utf8"))).toEqual({
      checkedAt: expect.any(Number),
      latest: "0.2.0",
      sizeBytes: binary.byteLength,
      minimumVersion: "0.1.0",
    });
  });

  test("answers nothing when the channel is unreachable", async () => {
    stub.stamp = releaseSigner().stamp;
    let asked = false;
    const offline: typeof fetch = async () => {
      asked = true;
      throw new Error("offline");
    };
    expect(await probeRelease({}, offline)).toBe(undefined);
    expect(asked).toBe(true);
  });

  test("probes nothing when the build names no channel", async () => {
    expect(await probeRelease({}, async () => new Response("", { status: 500 }))).toBe(undefined);
  });
});

describe("an update an adapter asks for", () => {
  const needs = (version: string) => new OlderCliError('The "acme" adapter', version);
  const argv = ["sync", "--json"];
  const binary = executable("0.2.0");

  function run(
    needed: OlderCliError,
    options: { home: string; online?: boolean; skip?: boolean; cut?: boolean },
  ) {
    const { keys, document } = channel("0.2.0", "0.1.0", binary);
    stub.stamp = keys.stamp;
    const { printer, errors } = capturedPrinter();
    const fetched: string[] = [];
    const recycled: string[] = [];
    const reran: string[][] = [];
    const served = origin(document, binary);
    const done = updateToRequired(
      printer,
      argv,
      needed,
      async (_entry, version) => {
        recycled.push(version);
      },
      { AIREG_HOME: options.home },
      {
        skip: () => options.skip === true,
        fetch: async (input, init) => {
          fetched.push(String(input));
          if (options.online === false) throw new Error("offline");
          if (options.cut === true && String(input).includes("/artifacts/")) return cutShort();
          return served(input, init);
        },
        reexec: async (version, args) => {
          reran.push([version, ...args]);
          return 0;
        },
      },
    );
    return { done, errors, fetched, recycled, reran };
  }

  /** The runtime's own words for a dropped connection, which the user should never see. */
  function cutShort(): Response {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(binary.slice(0, 4));
        controller.error(
          Object.assign(new Error("socket closed; pass `verbose: true` for more"), {
            code: "ECONNRESET",
          }),
        );
      },
    });
    return new Response(body, { headers: { "content-length": String(binary.byteLength) } });
  }

  test("installs the newest release that meets it, then runs the command again on it", async ({
    tmp,
  }) => {
    const { done, errors, recycled, reran } = run(needs("0.2.0"), { home: tmp });
    expect(await done).toBe(0);
    expect(await installedVersion({ AIREG_HOME: tmp })).toBe("0.2.0");
    expect(recycled).toEqual(["0.2.0"]);
    expect(reran).toEqual([["0.2.0", ...argv]]);
    expect(errors.join("")).toContain(
      `The "acme" adapter needs aireg 0.2.0 or later; this is ${VERSION}. Updating to 0.2.0`,
    );
  });

  test.for([
    {
      why: "the newest release falls short",
      needs: "0.3.0",
      options: {},
      asks: true,
      message: `The "acme" adapter needs aireg 0.3.0 or later; this is ${VERSION}, and the newest release is 0.2.0.`,
    },
    {
      why: "the release server cannot be reached",
      needs: "0.2.0",
      options: { online: false },
      asks: true,
      message: `The "acme" adapter needs aireg 0.2.0 or later; this is ${VERSION}, and the release server could not be reached to update it.`,
    },
    {
      why: "the download is cut short",
      needs: "0.2.0",
      options: { cut: true },
      asks: true,
      message: `The "acme" adapter needs aireg 0.2.0 or later; this is ${VERSION}, and the download of aireg 0.2.0 failed, so nothing was changed.`,
    },
    {
      why: "aireg does not update itself",
      needs: "0.2.0",
      options: { skip: true },
      asks: false,
      message: `The "acme" adapter needs aireg 0.2.0 or later; this is ${VERSION}.`,
    },
  ])(
    "installs nothing and says why when $why",
    async ({ needs: version, options, asks, message }, { tmp }) => {
      const { done, fetched, reran } = run(needs(version), { home: tmp, ...options });
      await expect(done).rejects.toThrow(message);
      await expect(done).rejects.not.toThrow(/verbose/);
      await expect(stat(versionBin("0.2.0", { AIREG_HOME: tmp }))).rejects.toThrow();
      expect(reran).toEqual([]);
      expect(fetched.length > 0).toBe(asks);
    },
  );

  // Installed in order, so the last is current, as after `aireg self update --rollback`.
  test.for([
    { why: "an installed version meets it", installed: ["0.2.0", "0.1.0"], downloads: false },
    { why: "no installed version meets it", installed: ["0.1.5", "0.1.0"], downloads: true },
    { why: "the one that meets it has no binary", installed: ["0.1.0"], downloads: true },
  ])("runs on 0.2.0 when $why", async ({ installed, downloads }, { tmp }) => {
    const env = { AIREG_HOME: tmp };
    await mkdir(versionDir("0.2.0", env), { recursive: true });
    for (const version of installed) await installBinary(version, executable(version), env);
    const { done, errors, fetched, recycled, reran } = run(needs("0.2.0"), {
      home: tmp,
      online: downloads,
    });
    expect(await done).toBe(0);
    expect(await installedVersion(env)).toBe("0.2.0");
    expect(recycled).toEqual(["0.2.0"]);
    expect(reran).toEqual([["0.2.0", ...argv]]);
    expect(fetched.length > 0).toBe(downloads);
    expect(
      errors.join("").includes(`Switching to aireg 0.2.0, which the "acme" adapter needs.`),
    ).toBe(!downloads);
  });
});
