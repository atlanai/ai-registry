import { gzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { tarGz, zip } from "#test/kit/site.ts";
import { unpack } from "./archive.ts";

function negativeSize(): Uint8Array {
  const header = Buffer.alloc(512);
  header.write("pax", 0, 100, "utf8");
  header.write("-0000001000\0", 124);
  header.write("g", 156);
  return gzipSync(Buffer.concat([header, Buffer.alloc(1024)]));
}

const LIMITS = { bytes: 1024, files: 1 };

test.each<[string, Uint8Array, string | RegExp]>([
  ["a path that leaves it", tarGz([{ path: "../escape", body: "x" }]), /not a path inside it/],
  ["an absolute path", zip({ "/etc/passwd": "x" }), /not a path inside it/],
  ["a link", tarGz([{ path: "outside", link: "/etc/passwd" }]), /which is a link/],
  [
    "more files than its limit",
    tarGz([
      { path: "a", body: "1" },
      { path: "b", body: "2" },
    ]),
    "fill's archive holds more than 1 file.",
  ],
  [
    "more bytes than its limit",
    tarGz([{ path: "a", body: "x".repeat(2048) }]),
    /unpacks to more than/,
  ],
  ["a header with a negative size", negativeSize(), /no valid size/],
  [
    "neither a .tar.gz nor a .zip",
    new TextEncoder().encode("plain"),
    /neither a .tar.gz nor a .zip/,
  ],
])("refuses an archive holding %s", (_, archive, message) => {
  expect(() => unpack("fill", archive, LIMITS)).toThrow(message);
});
