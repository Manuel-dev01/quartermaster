/**
 * The soak's pacing and stop rules, as pure functions so they can be tested without a chain or a clock.
 *
 *   nextDelay   steady schedule with uniform jitter around the mean
 *   backoff     exponential pause after consecutive failures, capped
 *   decide      before every payment: go, wait (and why, and until when) or stop for good (and why)
 */
import type { Limits } from "./config";

export type Rng = () => number;

/** Mean × (1 ± jitter), uniform. Never negative. */
export function nextDelay(meanMs: number, jitter: number, rng: Rng = Math.random): number {
  const u = rng() * 2 - 1;
  return Math.max(0, Math.round(meanMs * (1 + jitter * u)));
}

/** 0 failures → 0; then base, 2×base, 4×base … up to max. */
export function backoff(consecutiveFailures: number, baseMs: number, maxMs: number): number {
  if (consecutiveFailures <= 0) return 0;
  return Math.min(maxMs, baseMs * 2 ** Math.min(consecutiveFailures - 1, 30));
}

/** The on-chain period (ERC20PeriodTransfer) window that `nowS` falls in. */
export function periodWindow(nowS: number, startS: number, periodSeconds: number): { startS: number; endS: number } {
  if (periodSeconds <= 0 || nowS < startS) return { startS, endS: startS + Math.max(periodSeconds, 0) };
  const k = Math.floor((nowS - startS) / periodSeconds);
  return { startS: startS + k * periodSeconds, endS: startS + (k + 1) * periodSeconds };
}

export interface Snapshot {
  nowMs: number;
  /** First payment of this run (ms), if any. */
  firstAtMs?: number;
  settled: number;
  /** Payments started but not resolved yet (in flight, pending or awaiting reconciliation). */
  unresolved: number;
  /** Atomic tUSD8 settled so far. */
  spent: bigint;
  /** Atomic tUSD8 of unresolved payments (counted as if they will settle). */
  reserved: bigint;
  /** Price of the next payment (atomic; the configured maximum until the vendor has quoted). */
  price: bigint;
  errors: number;
  /** Agents that may pay right now (not halted, not busy). */
  idleAgents: number;
  /** Agents not halted. */
  liveAgents: number;
  /** Relayer gas this run has used (wei): receipts, plus estimates for settled payments without one yet. */
  gasWei?: bigint;
  /** Estimated gas cost (wei) of each unresolved payment and of the next one. */
  gasPerPaymentWei?: bigint;
  /** Latest relayer balance (wei), if known. */
  relayerWei?: bigint;
  /** The root's daily limit and what this run has settled or reserved in the current period. */
  period?: { amount: bigint; used: bigint; endsAtMs: number };
  /** Until when an error backoff holds. */
  backoffUntilMs?: number;
}

export type Decision =
  | { action: "go" }
  | { action: "wait"; reason: string; untilMs?: number }
  | { action: "stop"; reason: string; done: boolean };

const fmt = (atomic: bigint) => {
  const s = atomic.toString().padStart(7, "0");
  return `${s.slice(0, -6)}.${s.slice(-6)}`.replace(/\.?0+$/, "") + " tUSD8";
};

const fmtEth = (wei: bigint) => (Number(wei / 10n ** 12n) / 1e6).toString();

export function decide(s: Snapshot, l: Limits): Decision {
  // final stops first: these end the run
  if (s.settled >= l.maxCount) return { action: "stop", done: true, reason: `Reached the target: ${s.settled} payments settled (max ${l.maxCount}).` };
  if (s.spent + s.price > l.maxSpend)
    return { action: "stop", done: true, reason: `Reached the spending limit: ${fmt(s.spent)} settled of ${fmt(l.maxSpend)}.` };
  const gasEach = s.gasPerPaymentWei ?? 0n;
  if (s.gasWei !== undefined && s.gasWei + gasEach > l.maxGasWei && s.unresolved === 0)
    return { action: "stop", done: true, reason: `Reached the gas budget: ${fmtEth(s.gasWei)} tQDAY of ${fmtEth(l.maxGasWei)} used by the relayer for this run.` };
  if (s.firstAtMs !== undefined && s.nowMs - s.firstAtMs >= l.maxHours * 3_600_000)
    return { action: "stop", done: true, reason: `Ran for the maximum ${l.maxHours} h.` };
  if (s.errors >= l.maxErrors) return { action: "stop", done: false, reason: `Stopped after ${s.errors} failed or refused payments (limit ${l.maxErrors}); look at the reasons before restarting.` };
  if (s.liveAgents === 0) return { action: "stop", done: false, reason: "Every soak agent is halted after repeated refusals; look at the reasons before restarting." };

  // waits: the run continues once the condition clears
  if (s.settled + s.unresolved >= l.maxCount) return { action: "wait", reason: "The remaining payments are in flight; waiting for them to resolve." };
  if (s.spent + s.reserved + s.price > l.maxSpend) return { action: "wait", reason: "The spending limit is reserved by payments in flight; waiting for them to resolve." };
  if (s.gasWei !== undefined && s.gasWei + gasEach * BigInt(s.unresolved + 1) > l.maxGasWei)
    return { action: "wait", reason: "The gas budget is reserved by payments in flight; waiting for them to resolve." };
  if (s.backoffUntilMs !== undefined && s.nowMs < s.backoffUntilMs) return { action: "wait", reason: "Backing off after errors.", untilMs: s.backoffUntilMs };
  if (s.relayerWei !== undefined && s.relayerWei < l.minRelayerWei)
    return { action: "wait", reason: "The facilitator relayer is low on gas; paused until it's topped up (the judge sandbox keeps what's left)." };
  if (s.period && (s.period.used + s.price) * 1000n > s.period.amount * BigInt(Math.round(l.periodHeadroom * 1000)))
    return { action: "wait", reason: "This period's share of the root's daily limit is used; paused until the next period.", untilMs: s.period.endsAtMs };
  if (s.idleAgents === 0) return { action: "wait", reason: "Every agent is busy." };
  return { action: "go" };
}
