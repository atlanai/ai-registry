import { describe, expect, test } from "vitest";
import { parseConfig } from "./parse.ts";

const HEAD = `schemaVersion: 1
revision: 3
accounts:
  - id: acc_1
    registry: acme
`;

function config(jobs: string): string {
  return `${HEAD}jobs:\n${jobs}`;
}

describe("parseConfig", () => {
  test("refuses a schedule shorter than a minute", () => {
    expect(() =>
      parseConfig(
        config(`  - id: job_1
    account: acc_1
    schedule: { every: 30s }
    steps:
      - { name: pull, kind: pull, root: /tmp/scope }
`),
      ),
    ).toThrow(/at least 60 seconds/);
  });

  test("keeps an adapter's own fields but refuses a typo on a built-in step", () => {
    const parsed = parseConfig(
      config(`  - id: job_1
    account: acc_1
    steps:
      - { name: probe, kind: probe, content: store }
`),
    );
    expect(parsed.jobs[0]?.steps[0]?.extra).toEqual({ content: "store" });
    expect(() =>
      parseConfig(
        config(`  - id: job_1
    account: acc_1
    steps:
      - { name: pull, kind: pull, root: /tmp/scope, contnet: store }
`),
      ),
    ).toThrow(/does not take "contnet"/);
  });

  test("refuses a step destination the grammar refuses", () => {
    const origins = (to: string) =>
      parseConfig(
        config(
          `  - id: job_1\n    account: acc_1\n    steps:\n      - { name: mine, kind: origins, to: ${to}, select: { from: /tmp } }\n`,
        ),
      );
    expect(() => origins("acme/eng")).not.toThrow();
    expect(() => origins("Acme/Eng")).toThrow(
      "`jobs[0].steps[0].to` must be <registry>/<namespace>.",
    );
  });
});
