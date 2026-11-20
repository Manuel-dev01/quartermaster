/**
 * Per-session state: a spend limit, rate limits, a payment lock (one payment at a time, so the spend limit can't
 * be raced), and the session's own ledger for report(). stdio has one session per process; Streamable HTTP has
 * one per MCP session id. The on-chain caveats remain the real bound; these are fail-fast guards on top.
 */
import type { Address, Hex } from "viem";
import { toAtomic, type McpConfig } from "./config";

export class RateWindow {
  private hits: number[] = [];
  constructor(
    readonly limit: number,
    readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}
  /** Take a slot, or return how many seconds until one frees up. */
  take(): { ok: true } | { ok: false; retryAfterS: number } {
    const t = this.now();
    this.hits = this.hits.filter((h) => h > t - this.windowMs);
    if (this.hits.length >= this.limit) return { ok: false, retryAfterS: Math.max(1, Math.ceil((this.hits[0]! + this.windowMs - t) / 1000)) };
    this.hits.push(t);
    return { ok: true };
  }
}

export interface PaymentRecord {
  at: string;
  url: string;
  purpose: string;
  amount: bigint;
  payTo: Address;
  agentId?: bigint;
  /**
   * "settled" (receipt seen), "pending" (sent, outcome unknown: never pay again for it; it counts against the
   * session limit) or "dry-run".
   */
  outcome: "settled" | "pending" | "dry-run";
  status?: string;
  tx?: Hex;
  settlementId?: string;
  explorerUrl?: string;
}

export interface DelegationRecord {
  at: string;
  kind?: "delegation" | "hire-allowance";
  approvalId?: string;
  to: Address;
  cap: bigint;
  expiresAt: bigint;
  hash?: Hex;
  file?: string;
  dryRun: boolean;
}

export class Session {
  readonly id: string;
  readonly cap: bigint;
  readonly maxPerPayment: bigint;
  /** Most this session may hand on through delegations (delegate_budget, hire allowances). */
  readonly delegationCap: bigint;
  delegated = 0n;
  /** Settled plus pending (a pending payment may have gone through, so it counts). */
  spent = 0n;
  readonly payments: PaymentRecord[] = [];
  readonly delegations: DelegationRecord[] = [];
  readonly reports: { at: string; status: string; summary: string }[] = [];
  readonly calls: RateWindow;
  readonly pays: RateWindow;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(cfg: Pick<McpConfig, "limits">, id = "stdio", now: () => number = Date.now) {
    this.id = id;
    this.cap = toAtomic(cfg.limits.sessionSpendCap);
    this.maxPerPayment = toAtomic(cfg.limits.maxPerPayment);
    this.delegationCap = toAtomic(cfg.limits.sessionDelegationCap);
    this.calls = new RateWindow(cfg.limits.callsPerMinute, 60_000, now);
    this.pays = new RateWindow(cfg.limits.paymentsPerMinute, 60_000, now);
  }

  get left(): bigint {
    return this.cap > this.spent ? this.cap - this.spent : 0n;
  }

  get delegationLeft(): bigint {
    return this.delegationCap > this.delegated ? this.delegationCap - this.delegated : 0n;
  }

  /** Run `fn` after every earlier locked call has finished (payments are serialised). */
  lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }
}
