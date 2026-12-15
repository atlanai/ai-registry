import { describe, expect, test } from "vitest";
import { formatConfig, parseConfig } from "./parse.ts";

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

  test("refuses a step that needs one the job does not have", () => {
    expect(() =>
      parseConfig(
        config(`  - id: job_1
    account: acc_1
    steps:
      - { name: pull, kind: pull, root: /tmp/scope, needs: [missing] }
`),
      ),
    ).toThrow(/needs "missing"/);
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

  test("refuses an adapter pin under a name that is not an adapter id", () => {
    expect(
      parseConfig(`${HEAD}jobs: []\nadapters:\n  acme: ./adapters/acme/1.0.0/adapter.mjs\n`)
        .adapters,
    ).toEqual({
      acme: "./adapters/acme/1.0.0/adapter.mjs",
    });
    expect(() => parseConfig(`${HEAD}jobs: []\nadapters:\n  ../acme: ./x.mjs\n`)).toThrow(
      '`adapters` names "../acme", which is not an adapter id.',
    );
  });

  test("round-trips through format", () => {
    const text = config(`  - id: job_1
    account: acc_1
    schedule: { every: 900, enabled: false }
    steps:
      - { name: pull, kind: pull, root: /tmp/scope, policy: report }
`);
    expect(parseConfig(formatConfig(parseConfig(text)))).toEqual(parseConfig(text));
  });
});
