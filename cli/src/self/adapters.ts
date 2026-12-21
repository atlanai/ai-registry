import type { SourceAdapter } from "#adapter/contract.ts";
import { messageOf } from "#adapter/errors.ts";
import { isRecord } from "#adapter/fields.ts";
import { sanitizeText } from "#adapter/text.ts";
import { loadAdapters } from "#core/adapter/load.ts";
import { adapterCacheDir } from "#core/store/paths.ts";

/** Enough to delete a few files; a stuck adapter must not hold up the uninstall. */
const UNINSTALL_TIMEOUT_MS = 30_000;

/** What one adapter removed, or would; with `error`, why it could not, and the uninstall went on. */
export interface AdapterRemoval {
  id: string;
  removed: string[];
  error?: string;
}

/** Only adapters that load and declare `uninstall`; the rest are left out. */
export async function uninstallAdapters(
  dryRun: boolean,
  options: { adapters?: readonly SourceAdapter[]; timeoutMs?: number } = {},
): Promise<AdapterRemoval[]> {
  const adapters = options.adapters ?? (await loadAdapters()).loaded;
  const timeoutMs = options.timeoutMs ?? UNINSTALL_TIMEOUT_MS;
  return Promise.all(
    adapters
      .filter((adapter) => typeof adapter.uninstall === "function")
      .map((adapter) => uninstallOne(adapter, dryRun, timeoutMs)),
  );
}

async function uninstallOne(
  adapter: SourceAdapter,
  dryRun: boolean,
  timeoutMs: number,
): Promise<AdapterRemoval> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  // Raced rather than trusted to the signal, since an adapter may ignore it.
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`It did not finish within ${timeoutMs / 1000} seconds.`));
    }, timeoutMs);
  });
  try {
    const context = { dryRun, signal: controller.signal, cacheDir: adapterCacheDir(adapter.id) };
    const result: unknown = await Promise.race([adapter.uninstall?.(context), expired]);
    return { id: adapter.id, removed: pathsOf(result) };
  } catch (error) {
    return { id: adapter.id, removed: [], error: sanitizeText(messageOf(error)) };
  } finally {
    clearTimeout(timer);
  }
}

function pathsOf(result: unknown): string[] {
  const removed = isRecord(result) ? result.removed : undefined;
  if (!Array.isArray(removed)) throw new Error("It returned no `removed` list.");
  return removed.filter((path): path is string => typeof path === "string");
}
