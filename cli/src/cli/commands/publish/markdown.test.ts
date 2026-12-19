import { describe, expect, test } from "vitest";
import { ExitCode } from "#core/errors.ts";
import { formatPublishMarkdown } from "./markdown.ts";
import type { PublishOutcome } from "./result.ts";

describe("formatPublishMarkdown", () => {
  test("escapes pipes, newlines, HTML brackets, backticks, ANSI escapes and bidi controls", () => {
    const hostileName = "bad|name\nwith`backticks`and<script>alert(1)</script>\u001B[31m\u202E";
    const outcome: PublishOutcome = {
      data: {
        dryRun: true,
        target: { registry: "team|reg<x>", namespace: "eng`ns" },
        artifacts: [
          {
            name: hostileName,
            kind: "skill",
            registry: "team|reg<x>",
            namespace: "eng`ns",
            from: "0.1.0",
            version: "0.1.1",
            digest: "sha256:abc",
            belowLatest: false,
            published: false,
            dependsOn: [],
            withheld: {
              version: "0.1.0",
              status: "blocked",
              reason: "unsafe | <img src=x onerror=1>\n[link](javascript:alert(1))",
            },
            filesChanged: { added: [], changed: ["SKILL.md"], removed: [] },
          },
        ],
        skipped: [
          {
            name: "skip`me",
            kind: "skill",
            path: "skills/skip\n<tag>",
            reason: "reason with | pipe and `tick` and <b>html</b>",
          },
        ],
      },
      unchanged: [],
      warnings: ["warning\nwith <script>x</script> and [bad](https://evil.example) \u202E"],
      problems: [
        {
          artifact: "eng/broken|skill",
          kind: "skill",
          path: "skills/broken\r\n<svg>",
          message: "bad `frontmatter` | <script>boom()</script>",
          hint: "Fix in `skills/broken`\nnext line",
          exitCode: ExitCode.Error,
        },
      ],
      since: "origin/main\n<script>",
    };

    const md = formatPublishMarkdown(outcome);

    expect(md).not.toContain("<script>");
    expect(md).not.toContain("<img");
    expect(md).not.toContain("<b>");
    expect(md).not.toContain("<svg>");
    expect(md).not.toContain("\u001B");
    expect(md).not.toContain("\u202E");
    expect(md).toContain("&lt;script&gt;");
    expect(md).toContain("\\[link\\]");
    expect(md).toContain("\\[bad\\]");

    // Every table data row stays on one line with 5 cells (6 unescaped pipe delimiters).
    const tableLines = md.split("\n").filter((line) => line.startsWith("| "));
    expect(tableLines).toHaveLength(3);
    const dataRow = tableLines[2] as string;
    const unescapedPipes = dataRow.replaceAll("\\|", "").split("|").length - 1;
    expect(unescapedPipes).toBe(6);
    expect(dataRow).toContain("`` ");
  });
});
