import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import type {
  UiEvent,
  UiPlan,
  UiRunEventBody,
  UiRunStarted,
  UiState,
} from "../../src/cli/ui/protocol.ts";
import { initialState, SAMPLE_FILE } from "./fixtures.ts";

type Handler = (params: Record<string, unknown>) => unknown;

const STEP_MS = 250;

/** Fixture state that changes as the page acts, and the event streams watching it. */
class MockStore {
  state: UiState = initialState();
  readonly clients = new Set<ServerResponse>();
  #runs = 0;
  #seq = 0;

  emit(event: UiEvent): void {
    for (const client of this.clients)
      client.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  changed(): void {
    this.state = { ...this.state, readAtMs: Date.now() };
    this.emit({ type: "state.changed", readAtMs: this.state.readAtMs });
  }

  launch(label: string, command: string, lines: string[], done: () => void): UiRunStarted {
    const runId = `run_${++this.#runs}`;
    const run = {
      id: runId,
      label,
      state: "running",
      startedAtMs: Date.now(),
      endedAtMs: undefined,
      error: undefined,
    };
    this.state = { ...this.state, runs: [run, ...this.state.runs] };
    this.changed();
    lines.forEach((line, at) => {
      setTimeout(
        () => this.#event(runId, { eventType: "run.output", data: { line } }),
        STEP_MS * (at + 1),
      );
    });
    setTimeout(() => this.#finish(runId, label, done), STEP_MS * (lines.length + 1));
    return { runId, command };
  }

  #finish(runId: string, label: string, done: () => void): void {
    done();
    const runs = this.state.runs.map((run) =>
      run.id === runId ? { ...run, state: "succeeded", endedAtMs: Date.now() } : run,
    );
    this.state = { ...this.state, runs };
    this.#event(runId, {
      eventType: "run.finished",
      data: { ok: true, exitCode: 0, summary: `${label} finished.` },
    });
    this.changed();
  }

  #event(runId: string, event: UiRunEventBody): void {
    this.emit({ type: "run.event", runId, seq: ++this.#seq, occurredAtMs: Date.now(), ...event });
  }

  mark(key: string, next: string): void {
    const artifacts = this.state.artifacts.map((artifact) =>
      artifact.key === key || artifact.name === key
        ? {
            ...artifact,
            state: next,
            installedVersion: next === "ok" ? artifact.version : "",
            removable: next === "ok",
          }
        : artifact,
    );
    this.state = { ...this.state, artifacts };
  }
}

interface MockPlan {
  source: string;
  select: string[];
  changes: string[];
  trustNeeded: string[];
}

function shellWord(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function addCommand(source: string, select: readonly string[], trust: readonly string[]): string {
  const words = [
    "aireg",
    "add",
    ...select.map((name) => shellWord(`--select=${name}`)),
    ...trust.map((name) => shellWord(`--trust=${name}`)),
    "--yes",
    "--",
    shellWord(source),
  ];
  return words.join(" ");
}

function plan(plans: Map<string, MockPlan>, params: Record<string, unknown>): UiPlan {
  const source = String(params.source);
  if (source.includes("bad")) {
    throw Object.assign(new Error("That source could not be read."), {
      hint: "Check the address.",
    });
  }
  const select = Array.isArray(params.select) ? params.select.map(String) : [];
  const pluginOnly = source.includes("plugin") && !source.includes("mixed");
  let names: string[];
  if (pluginOnly) names = [];
  else if (select.length > 0) names = select;
  else names = ["review-helper-5"];
  const trustNeeded = source.includes("plugin")
    ? [{ plugin: "example-plugin", carries: ["hooks", "MCP servers"] }]
    : [];
  const planId = `plan_${Date.now()}`;
  plans.set(planId, {
    source,
    select,
    changes: names,
    trustNeeded: trustNeeded.map((need) => need.plugin),
  });
  const output =
    trustNeeded.length > 0
      ? [
          'warning: Would not install "example-plugin", which carries hooks and MCP servers that run as you.',
          `hint: Read what it runs, then run \`aireg add ${shellWord(source)} -s example-plugin --trust example-plugin\`.`,
        ].join("\n")
      : "";
  return {
    planId,
    source,
    changes: names.map((name) => ({ name, kind: "skill", action: "install", version: "1.0.0" })),
    trustNeeded,
    output,
    command: addCommand(source, select, []),
  };
}

function applyPlan(
  store: MockStore,
  plans: Map<string, MockPlan>,
  params: Record<string, unknown>,
): UiRunStarted {
  const planId = String(params.planId ?? "");
  const kept = plans.get(planId);
  if (kept === undefined) {
    throw Object.assign(new Error("That plan has expired or was already used."), {
      hint: "Preview it again.",
    });
  }
  const trust = Array.isArray(params.trust) ? params.trust.map(String) : [];
  const unasked = trust.filter((name) => !kept.trustNeeded.includes(name));
  if (unasked.length > 0) {
    throw new Error(`The plan does not need trust for ${unasked.join(", ")}.`);
  }
  const trusted = kept.trustNeeded.filter((name) => trust.includes(name));
  if (kept.changes.length === 0 && trusted.length === 0) {
    throw Object.assign(new Error("Trust at least one plugin before installing."), {
      hint: "Tick a plugin to trust it.",
    });
  }
  plans.delete(planId);
  const installed = [...kept.changes, ...trusted];
  return store.launch(
    "add",
    addCommand(kept.source, kept.select, trusted),
    ["Resolving…", "Fetching…", "Linking into claude-code", "Done."],
    () => {
      for (const name of installed) store.mark(name, "ok");
    },
  );
}

function handlers(store: MockStore): Record<string, Handler> {
  const plans = new Map<string, MockPlan>();
  return {
    "state.snapshot": () => store.state,
    "artifact.file": (params) => ({
      key: String(params.key),
      text: SAMPLE_FILE,
      from: "installed",
    }),
    "install.plan": (params) => plan(plans, params),
    "install.apply": (params) => applyPlan(store, plans, params),
    "remove.start": (params) =>
      store.launch(
        "remove",
        `aireg remove ${String(params.key)}`,
        ["Unlinking…", "Deleting…"],
        () => store.mark(String(params.key), "available"),
      ),
    "sync.start": () =>
      store.launch(
        "sync",
        "aireg sync",
        ["Reading lockfile…", "3 artifacts current", "Done."],
        () => undefined,
      ),
    "doctor.run": () => ({
      ok: false,
      checks: [
        { name: "Lockfile", ok: true, detail: "" },
        { name: "Links", ok: false, detail: "2 links point at missing folders. Run `aireg sync`." },
      ],
      output: "doctor output",
    }),
    "run.cancel": () => ({ cancelled: false }),
  };
}

async function answer(
  request: IncomingMessage,
  response: ServerResponse,
  table: Record<string, Handler>,
) {
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
  const call = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    id: number;
    method: string;
    params?: Record<string, unknown>;
  };
  response.setHeader("content-type", "application/json");
  try {
    const handler = table[call.method];
    if (handler === undefined) throw new Error("There is no such method.");
    response.end(
      JSON.stringify({ jsonrpc: "2.0", id: call.id, result: handler(call.params ?? {}) }),
    );
  } catch (error) {
    const { message, hint } = error as Error & { hint?: string };
    response.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: call.id,
        error: { code: -32000, message, data: { hint } },
      }),
    );
  }
}

/** Fixture `/session`, `/rpc` and `/events` for `vite` alone; never part of the build. */
export function mockServer(): Plugin {
  const store = new MockStore();
  const table = handlers(store);
  return {
    name: "aireg-mock-server",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = (request.url ?? "/").split("?")[0];
        if (path === "/session" && request.method === "POST") {
          response.writeHead(204, {
            "set-cookie": "aireg-mock=1; HttpOnly; SameSite=Strict; Path=/",
          });
          response.end();
        } else if (path === "/events") {
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
          });
          response.write(": connected\n\n");
          store.clients.add(response);
          request.on("close", () => store.clients.delete(response));
        } else if (path === "/rpc" && request.method === "POST") {
          void answer(request, response, table);
        } else {
          next();
        }
      });
    },
  };
}
