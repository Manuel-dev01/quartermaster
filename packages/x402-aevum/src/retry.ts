/** Jittered exponential backoff for idempotent RPC work (reads, and re-broadcasting the *same* signed tx). */
import { BaseError, HttpRequestError, RpcRequestError, TimeoutError } from "viem";

export interface BackoffOptions {
  /** Retries after the first attempt. */
  retries?: number;
  baseMs?: number;
  maxMs?: number;
  factor?: number;
  /** Return false to give up at once (e.g. a revert, which won't change on retry). */
  isRetryable?: (err: unknown) => boolean;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** "Full jitter" delay for attempt n (0-based): uniform in [0, min(max, base·factor^n)]. */
export function backoffDelay(attempt: number, o: Pick<BackoffOptions, "baseMs" | "maxMs" | "factor" | "random"> = {}): number {
  const base = o.baseMs ?? 250;
  const max = o.maxMs ?? 5_000;
  const factor = o.factor ?? 2;
  const cap = Math.min(max, base * factor ** attempt);
  return Math.floor((o.random ?? Math.random)() * cap);
}

/** Transport-level failures worth retrying: timeouts, connection errors, HTTP 429/5xx, JSON-RPC "limit"/"busy". */
export function isTransientRpcError(err: unknown): boolean {
  if (err instanceof BaseError) {
    const timeout = err.walk((e) => e instanceof TimeoutError);
    if (timeout) return true;
    const http = err.walk((e) => e instanceof HttpRequestError) as HttpRequestError | null;
    if (http) return http.status === undefined || http.status === 429 || http.status >= 500;
    const rpc = err.walk((e) => e instanceof RpcRequestError) as RpcRequestError | null;
    if (rpc) return /rate|limit|busy|timeout|try again|temporar/i.test(rpc.message);
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|network/i.test(msg);
}

export async function withBackoff<T>(fn: (attempt: number) => Promise<T>, o: BackoffOptions = {}): Promise<T> {
  const retries = o.retries ?? 4;
  const isRetryable = o.isRetryable ?? isTransientRpcError;
  const doSleep = o.sleep ?? sleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= retries || !isRetryable(err)) throw err;
      const delay = backoffDelay(attempt, o);
      o.onRetry?.(err, attempt + 1, delay);
      await doSleep(delay);
    }
  }
}
