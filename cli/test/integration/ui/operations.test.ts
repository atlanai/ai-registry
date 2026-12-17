import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { describe, expect, test } from "vitest";
import { Operations, UiError } from "#cli/ui/operations.ts";
import type { PageReader } from "#cli/ui/page-state.ts";
import type { UiEvent } from "#cli/ui/protocol.ts";
import type { Command, Running, Stream } from "#core/child/commands.ts";
import { processAlive } from "#core/process.ts";

const GRACE_MS = 300;

const reader = {
  read: async () => ({ root: process.cwd(), console: { scope: "user" }, artifacts: [] }),
} as unknown as PageReader;

/** A child that prints its pid and shrugs off SIGINT. */
const STUBBORN = `
process.on("SIGINT", () => {});
console.log(process.pid);
setInterval(() => {}, 1000);
`;

interface Spawned {
  pids: Promise<number>[];
  signals: NodeJS.Signals[];
}

/** Runs `script` for every command; records what each child was sent. */
function nodeChildren(script: string, spawned: Spawned) {
  return (_command: Command, _root: string, onLine: (line: string, stream: Stream) => void) => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let pid: (value: number) => void = () => {};
    spawned.pids.push(new Promise((resolve) => (pid = resolve)));
    createInterface({ input: child.stdout }).on("line", (line) => {
      pid(Number(line));
      onLine(line, "stdout");
    });
    const done = new Promise<number>((resolve) =>
      child.once("close", (code) => resolve(code ?? -1)),
    );
    const running: Running = {
      done,
      cancel: (signal = "SIGINT") => {
        spawned.signals.push(signal);
        child.kill(signal);
      },
    };
    return running;
  };
}

interface DryRunReply {
  installed: string[];
  untrusted?: { name: string; carries: string[] }[];
  stderr?: string[];
}

/** Prints each dry run in turn as `aireg add --dry-run --json` would, and runs nothing else. */
function dryRunReplies(...replies: DryRunReply[]) {
  const launched: Command[] = [];
  const start = (
    command: Command,
    _root: string,
    onLine: (line: string, stream: Stream) => void,
  ) => {
    if (command.argv.includes("--dry-run")) {
      const reply = replies.shift() ?? { installed: [] };
      for (const line of reply.stderr ?? []) onLine(line, "stderr");
      const data = {
        registry: "acme",
        installed: reply.installed,
        untrusted: reply.untrusted ?? [],
      };
      onLine(JSON.stringify({ ok: true, data }), "stdout");
    } else launched.push(command);
    return { done: Promise.resolve(0), cancel: () => {} } satisfies Running;
  };
  return { start, launched };
}

function dryRuns(...installed: string[][]) {
  const { start, launched } = dryRunReplies(...installed.map((items) => ({ installed: items })));
  return { start, launched };
}

describe("the UI's children", () => {
  test.skipIf(process.platform === "win32")(
    "closing interrupts a run, then kills it once the grace is up, and waits for it",
    async () => {
      const spawned: Spawned = { pids: [], signals: [] };
      const operations = new Operations(
        reader,
        () => {},
        () => {},
        {
          start: nodeChildren(STUBBORN, spawned),
          graceMs: GRACE_MS,
        },
      );
      await operations.sync();
      const pid = await spawned.pids[0];
      await operations.close();
      expect(spawned.signals).toEqual(["SIGINT", "SIGKILL"]);
      await expect(operations.sync()).rejects.toThrow("stopping");
      expect(processAlive(pid ?? 0)).toBe(false);
    },
  );
});

describe("applying a plan", () => {
  test("installs when a fresh dry run shows what the preview did", async () => {
    const { start, launched } = dryRuns(["pr-review"], ["pr-review"]);
    const operations = new Operations(
      reader,
      () => {},
      () => {},
      { start },
    );
    const plan = await operations.plan("acme", ["pr-review"]);
    await operations.apply(plan.planId, []);
    expect(launched).toHaveLength(1);
    expect(launched[0]?.argv).toContain("--select=pr-review");
  });

  test("refuses when the registry changed since the preview", async () => {
    const { start, launched } = dryRuns(["pr-review"], ["pr-review", "reviewer"]);
    const operations = new Operations(
      reader,
      () => {},
      () => {},
      { start },
    );
    const plan = await operations.plan("acme", []);
    const refused = await operations.apply(plan.planId, []).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(UiError);
    expect((refused as UiError).message).toContain("The registry changed since the preview");
    expect((refused as UiError).hint).toBe("Preview again.");
    expect(launched).toEqual([]);
  });

  test("installs trusted plugins even when the untrusted preview had no ordinary changes", async () => {
    const preview: DryRunReply = {
      installed: [],
      untrusted: [{ name: "deploy-kit", carries: ["hooks", "mcpServers"] }],
    };
    const { start, launched } = dryRunReplies(preview, preview);
    const operations = new Operations(
      reader,
      () => {},
      () => {},
      { start },
    );
    const plan = await operations.plan("/tmp/mkt", ["deploy-kit"]);
    expect(plan.changes).toEqual([]);
    expect(plan.trustNeeded).toEqual([{ plugin: "deploy-kit", carries: ["hooks", "MCP servers"] }]);

    const empty = await operations.apply(plan.planId, []).catch((error: unknown) => error);
    expect(empty).toBeInstanceOf(UiError);
    expect((empty as UiError).message).toContain("Trust at least one plugin");
    expect(launched).toEqual([]);

    const unasked = await operations
      .apply(plan.planId, ["deploy-kit", "other"])
      .catch((error: unknown) => error);
    expect(unasked).toBeInstanceOf(UiError);
    expect((unasked as UiError).message).toContain("does not need trust for other");
    expect(launched).toEqual([]);

    // Neither refusal consumed the plan, so trusting deploy-kit now succeeds.
    const started = await operations.apply(plan.planId, ["deploy-kit"]);
    expect(started.command).toBe(
      "aireg add -g --select=deploy-kit --trust=deploy-kit --yes -- /tmp/mkt",
    );
    expect(launched).toHaveLength(1);
    expect(launched[0]?.argv).toEqual([
      "add",
      "-g",
      "--select=deploy-kit",
      "--trust=deploy-kit",
      "--yes",
      "--",
      "/tmp/mkt",
    ]);
  });

  test("orders and deduplicates trust flags to match trustNeeded, and allows partial trust", async () => {
    const preview: DryRunReply = {
      installed: ["docs-kit"],
      untrusted: [
        { name: "deploy-kit", carries: ["hooks"] },
        { name: "hook-kit", carries: ["mcpServers"] },
      ],
    };
    const events: UiEvent[] = [];
    const { start, launched } = dryRunReplies(preview, preview, preview, preview, preview, preview);
    const operations = new Operations(
      reader,
      (event) => events.push(event),
      () => {},
      { start },
    );
    const waitFinished = (runId: string) =>
      expect
        .poll(() =>
          events.some(
            (e) => e.type === "run.event" && e.eventType === "run.finished" && e.runId === runId,
          ),
        )
        .toBe(true);

    const first = await operations.plan("/tmp/mkt", []);
    const runAll = await operations.apply(first.planId, ["hook-kit", "deploy-kit", "hook-kit"]);
    expect(runAll.command).toBe(
      "aireg add -g --trust=deploy-kit --trust=hook-kit --yes -- /tmp/mkt",
    );
    await waitFinished(runAll.runId);

    const second = await operations.plan("/tmp/mkt", []);
    const runSubset = await operations.apply(second.planId, ["deploy-kit"]);
    expect(runSubset.command).toBe("aireg add -g --trust=deploy-kit --yes -- /tmp/mkt");
    expect(launched[1]?.argv).not.toContain("--trust=hook-kit");
    await waitFinished(runSubset.runId);

    const third = await operations.plan("/tmp/mkt", []);
    const runSafeOnly = await operations.apply(third.planId, []);
    expect(runSafeOnly.command).toBe("aireg add -g --yes -- /tmp/mkt");
    await waitFinished(runSafeOnly.runId);
  });

  test("refuses when what an untrusted plugin carries changed since the preview", async () => {
    const before: DryRunReply = {
      installed: [],
      untrusted: [{ name: "deploy-kit", carries: ["hooks"] }],
    };
    const after: DryRunReply = {
      installed: [],
      untrusted: [{ name: "deploy-kit", carries: ["hooks", "executables"] }],
    };
    const { start, launched } = dryRunReplies(before, after);
    const operations = new Operations(
      reader,
      () => {},
      () => {},
      { start },
    );
    const plan = await operations.plan("/tmp/mkt", ["deploy-kit"]);
    const refused = await operations
      .apply(plan.planId, ["deploy-kit"])
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(UiError);
    expect((refused as UiError).message).toContain("The registry changed since the preview");
    expect(launched).toEqual([]);
  });

  test("refuses when nothing would change and no trust is needed", async () => {
    const { start, launched } = dryRuns([]);
    const operations = new Operations(
      reader,
      () => {},
      () => {},
      { start },
    );
    const plan = await operations.plan("acme", []);
    const refused = await operations.apply(plan.planId, []).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(UiError);
    expect((refused as UiError).message).toContain("Nothing to install");
    expect(launched).toEqual([]);
  });
});
