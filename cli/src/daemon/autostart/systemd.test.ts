import { join } from "node:path";
import { describe, expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import type { ServiceSpec } from "./model.ts";
import { renderUnit } from "./systemd.ts";

function spec(home: string, suffix = ""): ServiceSpec {
  return {
    suffix,
    daemon: ["/home/u/.aireg/bin/aireg", "--internal-daemon"],
    starter: ["/home/u/.aireg/bin/aireg", "daemon", "start"],
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    stderrLog: "/home/u/.aireg/logs/daemon-stderr.log",
    home,
    configHome: join(home, ".config"),
    uid: 1000,
  };
}

describe("renderUnit", () => {
  test("escapes quotes, specifiers and variables", () => {
    const unit = renderUnit({
      ...spec("/home/u"),
      daemon: ['/opt/a "b"/100%/$HOME/registry', "--internal-daemon"],
      env: { PATH: "/x%y" },
    });
    expect(unit).toContain('ExecStart="/opt/a \\"b\\"/100%%/$$HOME/registry" "--internal-daemon"');
    expect(unit).toContain('Environment="PATH=/x%%y"');
  });

  test("refuses a value that would end the line", () => {
    expect(() => renderUnit({ ...spec("/home/u"), env: { PATH: "/a\nExecStart=/evil" } })).toThrow(
      /line break/,
    );
  });
});
