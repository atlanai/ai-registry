import { describe, expect, test } from "vitest";
import { tarGz, zip } from "#test/kit/site.ts";
import { unpack } from "./archive.ts";

describe("unpack", () => {
  test("refuses a path that leaves the archive, and an absolute one", () => {
    expect(() => unpack("fill", tarGz([{ path: "../escape", body: "x" }]))).toThrow(
      `fill's archive holds "../escape", which is not a path inside it.`,
    );
    expect(() => unpack("fill", zip({ "/etc/passwd": "x" }))).toThrow(/not a path inside it/);
  });

  test("refuses a link", () => {
    expect(() => unpack("fill", tarGz([{ path: "outside", link: "/etc/passwd" }]))).toThrow(
      `fill's archive holds "outside", which is a link.`,
    );
  });

  test("stops at its file and byte limits", () => {
    const many = tarGz([
      { path: "a", body: "1" },
      { path: "b", body: "2" },
    ]);
    expect(() => unpack("fill", many, { bytes: 1024, files: 1 })).toThrow(
      "fill's archive holds more than 1 file.",
    );
    const big = tarGz([{ path: "a", body: "x".repeat(2048) }]);
    expect(() => unpack("fill", big, { bytes: 1024, files: 10 })).toThrow(/unpacks to more than/);
  });

  test("refuses a zip whose entry points past its end or does not inflate", () => {
    const pastEnd = Buffer.from(zip({ a: "x" }));
    const entry = pastEnd.readUInt32LE(pastEnd.length - 6);
    const notDeflate = Buffer.from(pastEnd);
    pastEnd.writeUInt32LE(0xffff, entry + 42);
    notDeflate.writeUInt16LE(8, entry + 10);
    for (const archive of [pastEnd, notDeflate]) {
      expect(() => unpack("fill", archive)).toThrow(
        expect.objectContaining({ failure: "invalid", message: expect.stringMatching(/^fill's/) }),
      );
    }
  });
});
