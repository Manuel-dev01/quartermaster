/**
 * The rule: N denied attempts by one agent (in one realm) within a sliding window trips the breaker.
 * Events that name no agent are counted per delegation hash instead (→ tripDelegation). Each subject trips once;
 * later denials are recorded but don't send another transaction until `reset` (e.g. the realm released the agent).
 * Time comes from the watchtower's clock at ingest, not the reporter's, so a reporter can't backdate or bunch events.
 */
import type { Address, Hex } from "viem";

export interface RuleConfig {
  threshold: number;
  windowMs: number;
}

export type Subject = { type: "agent"; realm: Address; agent: Address } | { type: "delegation"; realm: Address; delegationHash: Hex };

export const subjectKey = (s: Subject) => (s.type === "agent" ? `${s.realm.toLowerCase()}:agent:${s.agent.toLowerCase()}` : `${s.realm.toLowerCase()}:hash:${s.delegationHash.toLowerCase()}`);

export interface Trigger {
  subject: Subject;
  count: number;
  firstAt: number;
  lastAt: number;
}

export class DenialWindow {
  private hits = new Map<string, number[]>();
  private tripped = new Set<string>();
  constructor(
    readonly cfg: RuleConfig,
    private readonly now: () => number = Date.now,
  ) {
    if (!(cfg.threshold >= 1) || !(cfg.windowMs > 0)) throw new Error("The rule needs threshold ≥ 1 and a positive window.");
  }

  /** Count one denial; returns a trigger the first time the subject reaches the threshold within the window. */
  record(s: Subject): Trigger | undefined {
    const k = subjectKey(s);
    const t = this.now();
    const list = (this.hits.get(k) ?? []).filter((x) => x > t - this.cfg.windowMs);
    list.push(t);
    this.hits.set(k, list);
    this.gc(t);
    if (this.tripped.has(k) || list.length < this.cfg.threshold) return undefined;
    this.tripped.add(k);
    return { subject: s, count: list.length, firstAt: list[0]!, lastAt: t };
  }

  /** Denials inside the window right now. */
  count(s: Subject): number {
    const t = this.now();
    return (this.hits.get(subjectKey(s)) ?? []).filter((x) => x > t - this.cfg.windowMs).length;
  }

  isTripped(s: Subject) {
    return this.tripped.has(subjectKey(s));
  }

  /** Mark as already handled (e.g. seen quarantined on chain) so no transaction is sent. */
  markTripped(s: Subject) {
    this.tripped.add(subjectKey(s));
  }

  /** Forget a trip (the realm released the agent or reset the delegation), so a new burst trips again. */
  reset(s: Subject) {
    const k = subjectKey(s);
    this.tripped.delete(k);
    this.hits.delete(k);
  }

  /** Untrip after a failed transaction so the next denial can retry. */
  untrip(s: Subject) {
    this.tripped.delete(subjectKey(s));
  }

  private gc(t: number) {
    if (this.hits.size < 10_000) return;
    for (const [k, v] of this.hits) if (!v.some((x) => x > t - this.cfg.windowMs)) this.hits.delete(k);
  }
}
