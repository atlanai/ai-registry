import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { renderPlist } from "./launchd.ts";
import type { ServiceSpec } from "./model.ts";

function spec(home: string, suffix = ""): ServiceSpec {
  return {
    suffix,
    daemon: ["/Users/u/.aireg/bin/aireg", "--internal-daemon"],
    starter: ["/Users/u/.aireg/bin/aireg", "daemon", "start"],
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    stderrLog: "/Users/u/.aireg/logs/daemon-stderr.log",
    home,
    configHome: join(home, ".config"),
    uid: 501,
  };
}

describe("renderPlist", () => {
  test("escapes markup in paths", () => {
    const plist = renderPlist({
      ...spec("/Users/u"),
      daemon: ["/a&b/<registry>", "--internal-daemon"],
    });
    expect(plist).toContain("<string>/a&amp;b/&lt;registry&gt;</string>");
  });
});
