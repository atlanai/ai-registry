import { describe, expect } from "vitest";
import { type PublishInput, SpecError } from "#adapter/index.ts";
import { test } from "#test/kit/fixtures.ts";
import { writeOffer } from "./publish.ts";

/** No other process writes these folders, so the lease is the run itself. */
const alone = <T>(_key: string, run: () => Promise<T>) => run();

const body = (text: string) => new TextEncoder().encode(text);

function offer(overrides: Partial<PublishInput> = {}): PublishInput {
  return {
    name: "lint",
    kind: "skill",
    namespace: "house",
    version: "1.0.0",
    description: "Lint it.",
    contentId: "sha256:unused-here",
    files: [{ path: "SKILL.md", content: body("---\nname: lint\n---\nOne.\n"), executable: false }],
    ...overrides,
  };
}

let root: string;
test.beforeEach(async ({ tmp }) => {
  root = tmp;
});

describe("writeOffer", () => {
  test("refuses anything that cannot be a path segment", async () => {
    await expect(writeOffer(root, [offer({ namespace: "../escape" })], "x", alone)).rejects.toThrow(
      SpecError,
    );
    await expect(
      writeOffer(root, [offer({ version: "not a version" })], "x", alone),
    ).rejects.toThrow(SpecError);
    await expect(writeOffer(root, [offer({ namespace: undefined })], "x", alone)).rejects.toThrow(
      /no namespace or version/,
    );
  });
});
