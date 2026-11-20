/**
 * Delivers queued webhook events. A 2xx answer is success. Anything else (or a timeout) is retried with exponential
 * backoff plus jitter (2 s, 4 s, 8 s … capped at 10 min); after `maxAttempts` the delivery moves to dead_letters.
 * Each retry re-sends the same body and delivery id with a fresh timestamp and signature.
 */
import { DELIVERY_HEADER, EVENT_HEADER, SIGNATURE_HEADER, signatureHeader } from "./hmac.ts";
import type { ReceiptsStore } from "./store.ts";

export interface DispatchOptions {
  fetch?: typeof fetch;
  now?: () => number;
  maxAttempts?: number;
  baseMs?: number;
  maxMs?: number;
  timeoutMs?: number;
  rand?: () => number;
}

export function retryDelayMs(attempt: number, baseMs: number, maxMs: number, rand: () => number = Math.random): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.round(exp / 2 + rand() * (exp / 2));
}

export async function dispatchDue(store: ReceiptsStore, o: DispatchOptions = {}): Promise<{ delivered: number; retried: number; dead: number }> {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const maxAttempts = o.maxAttempts ?? 8;
  const out = { delivered: 0, retried: 0, dead: 0 };
  for (const d of store.dueDeliveries(now())) {
    const t = Math.floor(now() / 1000);
    let status: number | null = null;
    let error: string;
    try {
      const res = await doFetch(d.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "quartermaster-receipts/1",
          [SIGNATURE_HEADER]: signatureHeader(d.secret, t, d.payload),
          [DELIVERY_HEADER]: d.id,
          [EVENT_HEADER]: d.event,
        },
        body: d.payload,
        redirect: "manual",
        signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
      });
      status = res.status;
      await res.body?.cancel().catch(() => {});
      if (res.status >= 200 && res.status < 300) {
        store.markDelivered(d.id, res.status);
        out.delivered++;
        continue;
      }
      error = `the endpoint answered HTTP ${res.status}`;
    } catch (e) {
      error = e instanceof Error && e.name === "TimeoutError" ? "the endpoint didn't answer in time" : "couldn't connect to the endpoint";
    }
    if (d.attempts + 1 >= maxAttempts) {
      store.markDead(d.id, status, `${error}; gave up after ${d.attempts + 1} attempts`);
      out.dead++;
    } else {
      store.markRetry(d.id, now() + retryDelayMs(d.attempts, o.baseMs ?? 2000, o.maxMs ?? 600_000, o.rand), status, error);
      out.retried++;
    }
  }
  return out;
}
