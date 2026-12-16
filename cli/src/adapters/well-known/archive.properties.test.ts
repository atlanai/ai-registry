import { posix, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { isAdapterError, isSafePath } from "#adapter/index.ts";
import { tarGz, zip } from "#test/kit/site.ts";
import { unpack } from "./archive.ts";

const RUNS = { numRuns: 200 };
const LIMITS = { bytes: 64 * 1024, files: 50 };

/** Runs unpack, and fails on any error but the adapter's own. */
function unpacked(archive: Uint8Array) {
  try {
    return unpack("fill", archive, LIMITS);
  } catch (error) {
    if (isAdapterError(error)) return undefined;
    throw error;
  }
}

/** A path segment an attacker might try: traversal, roots, drives, separators, or a plain name. */
const segment = fc.oneof(
  fc.constantFrom("..", ".", "", "C:", "c:", "\\", "..\\..", ".git", "GIT~1", "/", "~"),
  fc.stringMatching(/^[a-z0-9._-]{1,6}$/),
);
const hostilePath = fc
  .array(segment, { minLength: 1, maxLength: 4 })
  .map((parts) => parts.join("/"))
  .filter((path) => Buffer.byteLength(path) <= 100);

const body = fc.string({ maxLength: 64 });

/** Flips some bytes of a valid archive, so the parser sees nearly well-formed input. */
function mutated(archive: Uint8Array) {
  return fc
    .array(fc.tuple(fc.nat(), fc.integer({ min: 0, max: 255 })), { maxLength: 8 })
    .map((flips) => {
      const out = Uint8Array.from(archive);
      for (const [at, byte] of flips) out[at % out.byteLength] = byte;
      return out;
    });
}

const sampleTar = gunzipSync(
  tarGz([
    { path: "SKILL.md", body: "Fill.\n" },
    { path: "scripts/fill.sh", body: "#!/bin/sh\n", mode: 0o755 },
  ]),
);
// No .zip with flipped bytes until #344: a local header offset past the end throws a RangeError,
// and a broken deflate stream throws zlib's own error, rather than the adapter's.

/** True when the path, joined to a destination, stays inside it. */
function staysInside(path: string): boolean {
  const destination = resolve("/dest");
  const joined = resolve(destination, path);
  return joined.startsWith(`${destination}${sep}`) && !posix.isAbsolute(path);
}

describe("unpack, given untrusted bytes", () => {
  test("throws nothing but an adapter error on arbitrary or damaged bytes", () => {
    const bytes = fc.uint8Array({ maxLength: 2048 });
    const archive = fc.oneof(
      bytes,
      bytes.map((rest) => Uint8Array.from([0x50, 0x4b, ...rest])),
      bytes.map((rest) => Uint8Array.from([0x1f, 0x8b, ...rest])),
      bytes.map((tar) => new Uint8Array(gzipSync(tar))),
      // Flipped inside the tar, so a change reaches a header rather than the gzip checksum.
      mutated(sampleTar).map((tar) => new Uint8Array(gzipSync(tar))),
    );
    fc.assert(
      fc.property(archive, (input) => {
        expect(() => unpacked(input)).not.toThrow();
      }),
      RUNS,
    );
  });

  test("never yields a path outside the destination", () => {
    const entries = fc.array(fc.record({ path: hostilePath, body }), {
      minLength: 1,
      maxLength: 4,
    });
    const archive = fc.oneof(
      entries.map((files) => tarGz(files)),
      entries.map((files) => zip(Object.fromEntries(files.map((f) => [f.path, f.body])))),
    );
    fc.assert(
      fc.property(archive, (input) => {
        for (const file of unpacked(input) ?? []) {
          expect(isSafePath(file.path), file.path).toBe(true);
          expect(file.path).not.toMatch(/^[A-Za-z]:|^\/|\\/);
          expect(staysInside(file.path), file.path).toBe(true);
        }
      }),
      RUNS,
    );
  });
});
