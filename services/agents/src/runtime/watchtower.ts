/**
 * Watchtower: counts refused payment attempts per agent link in a sliding window and, past a threshold, has the
 * guardian trip that agent's delegation in the BreakerRegistry (a trip by delegation hash, so it kills that agent's
 * branch and everything under it, and leaves other runs alone). Then it raises an alert for the CFO.
 *
 * Two kinds of refusal:
 *  - "policy": our own runtime refused before signing (unverified payee, over a limit). The system worked; it only
 *    trips after several in the window.
 *  - "chain": the agent signed something the chain or the facilitator's on-chain simulation refused. Its own runtime
 *    didn't stop it, so treat it as compromised: one is enough.
 */
import type { Address, Hex } from "viem";

export interface Denial {
  agent: string;
  address: Address;
  /** The agent's own delegation (leaf-most link of its authority). */
  linkHash: Hex;
  kind: "policy" | "chain";
  reason: string;
  tx?: Hex;
}

export interface WatchtowerOptions {
  windowMs?: number;
  thresholds?: { policy: number; chain: number };
  now?: () => number;
  /** Trip the branch; returns the tx hash. */
  trip: (d: Denial, summary: string) => Promise<Hex | undefined>;
  alert: (a: { level: "warning" | "critical"; agent: string; message: string; tx?: Hex }) => void;
}

export class Watchtower {
  private readonly seen = new Map<Hex, { at: number; d: Denial }[]>();
  private readonly tripped = new Map<Hex, Hex | undefined>();
  private readonly windowMs: number;
  private readonly thresholds: { policy: number; chain: number };
  private readonly now: () => number;

  constructor(private readonly o: WatchtowerOptions) {
    this.windowMs = o.windowMs ?? 10 * 60_000;
    this.thresholds = o.thresholds ?? { policy: 3, chain: 1 };
    this.now = o.now ?? Date.now;
  }

  isTripped(linkHash: Hex): boolean {
    return this.tripped.has(linkHash.toLowerCase() as Hex);
  }

  /** Record a refusal; trips (once) when the window holds enough. Returns the trip tx, if it tripped now. */
  async deny(d: Denial): Promise<{ tripped: boolean; tx?: Hex }> {
    const key = d.linkHash.toLowerCase() as Hex;
    const t = this.now();
    const recent = (this.seen.get(key) ?? []).filter((x) => t - x.at <= this.windowMs);
    recent.push({ at: t, d });
    this.seen.set(key, recent);
    this.o.alert({ level: "warning", agent: d.agent, message: `refused (${d.kind}): ${d.reason}`, tx: d.tx });
    if (this.tripped.has(key)) return { tripped: false };
    const policy = recent.filter((x) => x.d.kind === "policy").length;
    const chain = recent.filter((x) => x.d.kind === "chain").length;
    if (chain < this.thresholds.chain && policy < this.thresholds.policy) return { tripped: false };
    const summary = `watchtower: ${chain} on-chain and ${policy} policy refusals in ${Math.round(this.windowMs / 60_000)} min`;
    this.tripped.set(key, undefined);
    const tx = await this.o.trip(d, summary);
    this.tripped.set(key, tx);
    this.o.alert({ level: "critical", agent: d.agent, message: `${d.agent}'s branch was frozen by the guardian (${summary}).`, tx });
    return { tripped: true, tx };
  }
}
