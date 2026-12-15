import { release } from "node:os";
import { NAME } from "#core/product.ts";
import { VERSION } from "#core/version.ts";

/**
 * The User-Agent aireg sends on its own requests, as RFC 9110 product tokens:
 * `aireg/<version> (<os> <os version>; <arch>) <runtime>/<version>`. Platform and runtime only,
 * never who or where.
 */
export function userAgent(
  version = VERSION,
  platform: string = process.platform,
  arch: string = process.arch,
  versions: Partial<Record<string, string>> = process.versions,
  osVersion: string = release(),
): string {
  // A release binary runs on Bun, whose `versions.node` is the Node version it emulates.
  const runtime =
    versions.bun === undefined ? `node/${versions.node ?? "unknown"}` : `bun/${versions.bun}`;
  // A kernel release can carry any byte; only what a comment can hold is kept.
  const os = osVersion.replace(/[^\w.+-]/g, "");
  return `${NAME}/${version} (${os === "" ? platform : `${platform} ${os}`}; ${arch}) ${runtime}`;
}
