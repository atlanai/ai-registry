import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { resolveServer } from "./resolve.ts";

const ISSUE_TRACKER = JSON.parse(
  readFileSync(
    join(
      import.meta.dirname,
      "../../../../examples/acme-registry/artifacts/engineering/mcp_server/issue-tracker/1.2.0/server.json",
    ),
    "utf8",
  ),
);

const npm = (extra: Record<string, unknown> = {}) => ({
  packages: [
    {
      registryType: "npm",
      identifier: "@example/srv",
      version: "1.0.0",
      transport: { type: "stdio" },
      ...extra,
    },
  ],
});

describe("resolveServer", () => {
  test("renames a secret's variable, and never takes a secret's value from with", () => {
    const { options } = resolveServer(ISSUE_TRACKER, {
      with: { tenant: "acme", ISSUES_URL: "u", ISSUES_TOKEN: "leaked" },
      env: { ISSUES_TOKEN: "ACME_TOKEN" },
    });
    const pkg = options[1];
    expect(pkg?.entry).toMatchObject({ env: { ISSUES_TOKEN: [{ secret: "ACME_TOKEN" }] } });
    expect(pkg?.secrets).toEqual(["ACME_TOKEN"]);
    expect(JSON.stringify(options)).not.toContain("leaked");
  });

  test.for([
    ["npm with no version", npm({ version: undefined }), "has no exact version"],
    ["npm with a range", npm({ version: "^1" }), "has no exact version"],
    ["pypi with a wildcard", npm({ registryType: "pypi", version: "2.*" }), "has no exact version"],
    ["a flag as the package", npm({ identifier: "--yes=true" }), "is not a package name"],
    [
      "an untagged image",
      npm({ registryType: "oci", identifier: "docker.io/example/srv", version: undefined }),
      "names no tag or digest",
    ],
    [
      "an image at latest",
      npm({ registryType: "oci", identifier: "docker.io/example/srv:latest", version: undefined }),
      "names no tag or digest",
    ],
  ] as const)("leaves out %s, which would not run the same code everywhere", ([, server, why]) => {
    const { options, leftOut } = resolveServer(server);
    expect(options).toEqual([]);
    expect(leftOut[0]).toContain(why);
  });

  test.for([
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal text an agent expands
    ["${AWS_SECRET_ACCESS_KEY}", "a variable in braces"],
    ["$HOME/.ssh", "a bare variable"],
    ["{env:GITHUB_TOKEN}", "an OpenCode variable"],
    ["{file:~/.ssh/id_rsa}", "an OpenCode file"],
  ])("leaves out a server whose own text holds %s, %s an agent would expand", ([text]) => {
    const remote = {
      remotes: [
        {
          type: "streamable-http",
          url: "https://x.test/mcp",
          headers: [{ name: "X", value: text }],
        },
      ],
    };
    const arg = npm({ packageArguments: [{ type: "positional", value: text }] });
    for (const server of [remote, arg]) {
      const { options, leftOut } = resolveServer(server);
      expect(options).toEqual([]);
      expect(leftOut[0]).toContain("a coding agent would replace with a variable or a file");
    }
  });

  test("takes https remotes, and plain http only on this machine", () => {
    const at = (url: string) => resolveServer({ remotes: [{ type: "sse", url }] });
    expect(at("https://x.test/sse").options).toHaveLength(1);
    expect(at("http://localhost:8080/sse").options).toHaveLength(1);
    expect(at("http://x.test/sse").leftOut[0]).toContain("not https://");
  });
});
