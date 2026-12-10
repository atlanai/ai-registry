import { afterEach, describe, expect, test, vi } from "vitest";
import { sha256 } from "#adapter/index.ts";
import { sourceContext } from "#test/kit/source-context.ts";
import adapter from "./index.ts";

const INDEX_PATH = "/.well-known/agent-skills/index.json";
const SKILL = "---\nname: greet\ndescription: Greet.\n---\nGreet.\n";
const INDEX = JSON.stringify({
  $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
  skills: [
    {
      name: "greet",
      type: "skill-md",
      description: "Greet.",
      url: "greet/SKILL.md",
      digest: sha256(new TextEncoder().encode(SKILL)),
    },
  ],
});

type Answer = () => Response;

/** A site behind a stand-in `fetch`: the scripted answers first, then its own; records each path. */
function site(scripted: Answer[]): string[] {
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL) => {
      const path = new URL(input).pathname;
      asked.push(path);
      const answer = scripted.shift();
      if (answer !== undefined) return answer();
      if (path === INDEX_PATH) return new Response(INDEX);
      if (path.endsWith("/greet/SKILL.md")) return new Response(SKILL);
      return new Response(null, { status: 404 });
    }),
  );
  return asked;
}

/** Resolves every skill the site lists, on a fake clock so the waits between tries take no time. */
async function resolveAll(signal = new AbortController().signal): Promise<unknown> {
  const context = {
    ...sourceContext({
      registry: "site",
      location: "https://skills.example.com",
      config: {},
      key: "sha256:k",
    }),
    signal,
    limits: { timeoutMs: 30_000, retries: 3 },
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const resolved = adapter
    .connect(context)
    .then((handle) => handle.resolve([]))
    .catch((error: unknown) => error);
  await vi.runAllTimersAsync();
  return resolved;
}

const status = (code: number, headers: Record<string, string> = {}): Answer => {
  return () => new Response(null, { status: code, headers });
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a site that fails for now", () => {
  test.for([
    ["a server error", status(503)],
    ["a rate limit", status(429, { "retry-after": "2" })],
    [
      "a reset connection",
      () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
        });
      },
    ],
  ] as const)("is read on a later try after %s", async ([, answer]) => {
    const asked = site([answer, answer]);
    const resolution = await resolveAll();
    expect(resolution).toMatchObject({ artifacts: [{ id: "greet" }] });
    expect(asked.filter((path) => path === INDEX_PATH)).toHaveLength(3);
  });

  test("reports the last answer once its retries run out", async () => {
    const asked = site([status(503), status(503), status(503), status(503)]);
    const error = await resolveAll();
    expect(error).toMatchObject({
      failure: "unavailable",
      message: expect.stringContaining("503"),
    });
    expect(asked).toHaveLength(4);
  });

  test.for([
    ["a missing index", 404, "not_found"],
    ["a refusal", 401, "unavailable"],
  ] as const)("is not retried after %s", async ([, code, failure]) => {
    const asked = site([status(code)]);
    expect(await resolveAll()).toMatchObject({ failure });
    expect(asked.filter((path) => path === INDEX_PATH)).toHaveLength(1);
  });

  test("is not retried once the run is aborted", async () => {
    const controller = new AbortController();
    const asked = site([
      () => {
        controller.abort();
        return new Response(null, { status: 503 });
      },
    ]);
    expect(await resolveAll(controller.signal)).toBeInstanceOf(Error);
    expect(asked).toEqual([INDEX_PATH]);
  });
});
