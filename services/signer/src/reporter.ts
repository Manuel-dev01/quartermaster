/**
 * Reports refusals to the watchtower (POST /events). Fire-and-forget: a slow or absent watchtower never blocks a
 * refusal (refusing is always safe). Undelivered events are kept in a small in-memory queue and retried on the
 * next report; the audit log in the signer's store is the durable record.
 */
import type { Address, Hex } from "viem";

/** The watchtower's normalised event shape. */
export interface DenialEvent {
  agent: Address;
  agentName?: string;
  delegationHash?: Hex;
  realm?: Address;
  reason: string;
  code?: string;
  source: "signer" | "agent" | "facilitator";
  kind?: "denied" | "error";
  at: string;
}

export type Reporter = (e: DenialEvent) => void;

export interface WatchtowerReporterOptions {
  url: string;
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxQueue?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export function watchtowerReporter(o: WatchtowerReporterOptions): Reporter & { flush(): Promise<void>; pending(): number } {
  const doFetch = o.fetch ?? fetch;
  const queue: DenialEvent[] = [];
  let inflight: Promise<void> = Promise.resolve();
  const send = async () => {
    while (queue.length) {
      const e = queue[0]!;
      try {
        const res = await doFetch(`${o.url.replace(/\/$/, "")}/events`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${o.token}` },
          body: JSON.stringify(e),
          signal: AbortSignal.timeout(o.timeoutMs ?? 5_000),
        });
        await res.body?.cancel().catch(() => {});
        if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
        if (!res.ok) o.log?.("the watchtower rejected a refusal report", { status: res.status });
        queue.shift();
      } catch {
        o.log?.("couldn't reach the watchtower; will retry with the next report", { queued: queue.length });
        return;
      }
    }
  };
  const report = ((e: DenialEvent) => {
    queue.push(e);
    if (queue.length > (o.maxQueue ?? 1000)) queue.shift();
    inflight = inflight.then(send);
  }) as Reporter & { flush(): Promise<void>; pending(): number };
  report.flush = () => (inflight = inflight.then(send));
  report.pending = () => queue.length;
  return report;
}
