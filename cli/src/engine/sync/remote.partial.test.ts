import { describe, expect, test } from "vitest";
import type { PublishInput, PublishOptions } from "#adapter/index.ts";
import { AdapterError } from "#adapter/index.ts";
import { publishPartial } from "./remote.ts";

const input = (name: string, version?: string) =>
  ({ name, kind: "skill", version }) as unknown as PublishInput;
const empty = () => ({
  published: new Map<string, string | undefined>(),
  sent: new Map<string, string>(),
  archived: new Set<string>(),
});

describe("publishPartial", () => {
  test("records what landed at the version sent, reports each refusal, and rethrows the first after", async () => {
    const refused = new AdapterError("acme", "invalid", "blocked");
    const result = empty();
    const failed: string[] = [];
    const sent: string[] = [];
    let asked: PublishOptions | undefined;
    const publish = async (_: readonly PublishInput[], options: PublishOptions) => {
      asked = options;
      return { refused: [{ index: 1, error: refused }] };
    };
    await expect(
      publishPartial(
        publish,
        [input("a", "1.0.0"), input("b"), input("c")],
        ["a", "b", "c"],
        result,
        {
          event: () => {},
          failed: (name) => failed.push(name),
          sent: (name) => sent.push(name),
        },
      ),
    ).rejects.toBe(refused);
    expect(asked).toEqual({ partial: true });
    expect(sent).toEqual(["a", "b", "c"]);
    expect([...result.published]).toEqual([
      ["a", "1.0.0"],
      ["c", undefined],
    ]);
    expect(failed).toEqual(["b"]);
  });
});
