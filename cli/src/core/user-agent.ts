import { NAME } from "#core/product.ts";
import { VERSION } from "#core/version.ts";

/**
 * The User-Agent aireg sends on its own requests, as RFC 9110 product tokens:
 * `aireg/<version> (<os>; <arch>) <runtime>/<version>`. Platform and runtime only, never who or where.
 */
export function userAgent(
  version = VERSION,
  platform: string = process.platform,
  arch: string = process.arch,
  versions: Partial<Record<string, string>> = process.versions,
): string {
  // A release binary runs on Bun, whose `versions.node` is the Node version it emulates.
  const runtime =
    versions.bun === undefined ? `node/${versions.node ?? "unknown"}` : `bun/${versions.bun}`;
  return `${NAME}/${version} (${platform}; ${arch}) ${runtime}`;
}
