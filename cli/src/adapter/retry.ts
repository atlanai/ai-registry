export interface RetryOptions {
  /** Further tries after the first, as `SourceLimits.retries` gives them. */
  retries: number;
  /** Whether another try could succeed where this one failed. */
  transient: (error: unknown) => boolean;
  /** Aborting ends the tries, and a wait rejects with its reason. */
  signal?: AbortSignal | undefined;
  /** Epoch milliseconds after which no try starts, so retries fit in the time a request has. */
  deadline?: number | undefined;
  wait?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
  random?: () => number;
}

const BASE_MS = 250;

/** A server asking for a longer pause gets its answer reported rather than a command that stalls. */
const MAX_WAIT_MS = 10_000;

/** Runs `run` until it succeeds or fails in a way retrying cannot fix, waiting longer each time. */
export async function retrying<T>(run: () => Promise<T>, options: RetryOptions): Promise<T> {
  for (let retry = 0; ; retry += 1) {
    try {
      return await run();
    } catch (error) {
      const ms = waitBefore(error, retry, options);
      if (ms === undefined) throw error;
      await (options.wait ?? sleep)(ms, options.signal);
    }
  }
}

function waitBefore(error: unknown, retry: number, options: RetryOptions): number | undefined {
  if (retry >= options.retries || options.signal?.aborted === true) return undefined;
  if (!options.transient(error)) return undefined;
  const ms = askedFor(error) ?? backoffMs(retry, options.random);
  if (ms > MAX_WAIT_MS) return undefined;
  if (options.deadline !== undefined && Date.now() + ms >= options.deadline) return undefined;
  return ms;
}

/** An `AdapterError`'s `retryAfterMs`, read by shape, as a packed adapter bundles its own class. */
function askedFor(error: unknown): number | undefined {
  const asked = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof asked === "number" && Number.isFinite(asked) ? Math.max(0, asked) : undefined;
}

/** Doubles from 250ms, with jitter over its upper half so many clients do not retry in step. */
export function backoffMs(retry: number, random: () => number = Math.random): number {
  const ceiling = BASE_MS * 2 ** retry;
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

// The global timer, so a test's fake clock runs it.
function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason);
      return;
    }
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}
