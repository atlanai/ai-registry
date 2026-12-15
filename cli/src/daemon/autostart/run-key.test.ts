import { describe, expect, test } from "vitest";
import { fakeExec } from "#test/kit/fake-exec.ts";
import type { ServiceSpec } from "./model.ts";
import { runKeyBackend } from "./run-key.ts";

const KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

function spec(suffix = ""): ServiceSpec {
  return {
    suffix,
    daemon: ["C:\\Program Files\\nodejs\\node.exe", "C:\\tools\\registry.mjs", "--internal-daemon"],
    starter: ["C:\\Program Files\\nodejs\\node.exe", "C:\\tools\\registry.mjs", "daemon", "start"],
    env: {},
    stderrLog: "C:\\Users\\u\\.registry\\logs\\daemon-stderr.log",
    home: "C:\\Users\\u",
    configHome: "C:\\Users\\u\\.config",
    uid: -1,
  };
}

const COMMAND = '"C:\\Program Files\\nodejs\\node.exe" "C:\\tools\\registry.mjs" "daemon" "start"';

describe("runKeyBackend", () => {
  test("adds the quoted login command under the per-user Run key", async () => {
    const fake = fakeExec();
    await runKeyBackend(spec(), fake.exec).install();
    expect(fake.calls).toEqual([`reg add ${KEY} /v AiregDaemon /t REG_SZ /d ${COMMAND} /f`]);
  });
});
