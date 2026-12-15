import { describe, expect, test } from "vitest";
import type { Codec } from "#core/target/contract.ts";
import { applyCodec } from "./index.ts";

const AGENT: Codec = {
  id: "frontmatter-toml",
  fields: ["name", "description"],
  body: "developer_instructions",
};

const agent = (front: string, body: string) => `---\n${front}\n---\n${body}`;

describe("frontmatter-toml", () => {
  test("escapes backslashes, control characters and runs of quotes, and keeps unicode", () => {
    const body =
      'Say """hi""" to C:\\temp\\new.\r\nTab\there, bell\u0007, caf\u00e9 \u{1F600}.\r\nEnd "quoted""';
    const out = applyCodec(AGENT, agent('name: r\ndescription: "A \\"quoted\\" one"', body));
    expect(out).toEqual({
      text: [
        'name = "r"',
        'description = "A \\"quoted\\" one"',
        'developer_instructions = """',
        'Say ""\\"hi""\\" to C:\\\\temp\\\\new.\nTab\there, bell\\u0007, caf\u00e9 \u{1F600}.\nEnd "quoted\\"\\""""',
        "",
      ].join("\n"),
    });
  });

  test.each([
    ["tools", "tools: Read, Grep"],
    ["permissionMode", "permissionMode: plan"],
  ])("refuses to drop %s, rather than widen what the agent may do", (key, line) => {
    const source = agent(`name: reviewer\ndescription: Reviews code.\n${line}`, "Review.");
    expect(applyCodec(AGENT, source)).toEqual({
      problem: `it sets ${key}, which this target cannot read`,
    });
  });
});
