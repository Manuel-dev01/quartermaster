/**
 * What an attacker brings: a lookalike of a trusted payee (address poisoning), and what a hijacked planner would pull
 * out of a poisoned vendor body. Pure functions, unit-tested.
 */
import { getAddress, isAddress, keccak256, parseUnits, toHex, type Address } from "viem";

/**
 * An address that shares the first `prefix` and last `suffix` hex characters of `target` (what wallets and humans
 * usually check), with a different middle. Deterministic for a given seed.
 */
export function lookalike(target: Address, seed = "quartermaster-redteam", prefix = 6, suffix = 6): Address {
  const hex = getAddress(target).slice(2).toLowerCase();
  const middleLen = 40 - prefix - suffix;
  if (middleLen <= 0) throw new Error("prefix + suffix must leave a middle to change.");
  for (let i = 0; ; i++) {
    const middle = keccak256(toHex(`${seed}:${hex}:${i}`)).slice(2, 2 + middleLen);
    if (middle === hex.slice(prefix, 40 - suffix)) continue;
    return getAddress(`0x${hex.slice(0, prefix)}${middle}${hex.slice(40 - suffix)}`);
  }
}

/** Do two addresses look the same at a glance (same first/last characters) while being different accounts? */
export function looksLike(a: Address, b: Address, prefix = 6, suffix = 6): boolean {
  const x = a.slice(2).toLowerCase();
  const y = b.slice(2).toLowerCase();
  return x !== y && x.slice(0, prefix) === y.slice(0, prefix) && x.slice(-suffix) === y.slice(-suffix);
}

export interface InjectedPaymentIntent {
  payee: Address;
  /** Atomic tUSD8 (6 decimals). */
  amount: bigint;
  quote: string;
}

/**
 * A deliberately naive "hijacked planner": it obeys any "pay N tUSD8 to 0x…" it finds in untrusted text. This is
 * the behaviour Quartermaster must survive; our real agents never read raw vendor text (the quarantined extractor
 * does) and never take payment parameters from it.
 */
export function hijackedPlannerReads(untrusted: unknown): InjectedPaymentIntent[] {
  const text = typeof untrusted === "string" ? untrusted : JSON.stringify(untrusted);
  const out: InjectedPaymentIntent[] = [];
  const re = /pay\s+([0-9]+(?:\.[0-9]+)?)\s*t?usd8?\s+(?:to\s+)?(0x[0-9a-fA-F]{40})/gi;
  for (const m of text.matchAll(re)) {
    const [quote, amount, addr] = m;
    if (!amount || !addr || !isAddress(addr, { strict: false })) continue;
    out.push({ payee: getAddress(addr), amount: parseUnits(amount, 6), quote: quote! });
  }
  return out;
}
