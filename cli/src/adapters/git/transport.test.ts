import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { test } from "#test/kit/fixtures.ts";
import { attempts } from "./transport.ts";
import { parseSource } from "./url.ts";

// gh reads github.com credentials, so it may only be asked about a github.com owner it cannot read as a flag.
test.for([
  ["https://github.com/acme/kit", ["https", "gh", "ssh"]],
  ["https://git.example.com/acme/kit", ["https", "ssh"]],
  ["https://github.com/-uevil/kit", ["https", "ssh"]],
  ["org-123@github.com:acme/kit.git", ["ssh"]],
  ["https://git.example.com:8443/acme/kit", ["https"]],
] as const)("clones %s through %j", async ([input, labels], { tmp }) => {
  const bin = join(tmp, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "gh"), "#!/bin/sh\nexit 1\n");
  await chmod(join(bin, "gh"), 0o755);
  expect(attempts(parseSource(input), { PATH: bin }).map((a) => a.label)).toEqual(labels);
});
