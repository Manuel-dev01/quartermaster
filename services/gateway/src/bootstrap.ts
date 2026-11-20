/**
 * The sandbox issuer's root grant, signed once by the treasury owner (qm-cfo): treasury → issuer, a lifetime cap, a
 * daily period limit (the on-chain bound on everything visitors can spend in a day), an expiry, the treasury's
 * breaker and the ERC-8004 verified-payee rule. Off-chain signature only; nothing is broadcast.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Address } from "viem";
import { describeDelegation, grantRoot, type DelegateSigner, type PayeePolicy, type QmContext } from "@quartermaster/sdk";
import { delegationHash, type Delegation } from "@quartermaster/x402-aevum";
import { delegationToJson } from "./registry";

export interface SandboxBootstrap {
  treasury: Address;
  owner: DelegateSigner;
  issuer: Address;
  /** atomic tUSD8 */
  cap: bigint;
  /** atomic tUSD8 per day */
  perDay: bigint;
  expiresAt: bigint;
  payeePolicy: PayeePolicy;
}

export const SANDBOX_DEFAULTS = {
  cap: 1_000_000n, // 1 tUSD8 in total
  perDay: 500_000n, // at most 0.5 tUSD8 per day across all visitors
  expiresAt: BigInt(Date.UTC(2026, 11, 31, 23, 59, 59) / 1000), // past Demo Day (15 Dec)
  payeePolicy: { minScore: 80, minCount: 1n, maxAge: 0 } satisfies PayeePolicy,
};

export async function bootstrapSandbox(ctx: QmContext, b: SandboxBootstrap): Promise<Delegation> {
  if (b.perDay > b.cap) throw new Error("The daily limit can't be above the lifetime cap.");
  return grantRoot(ctx, {
    treasury: b.treasury,
    owner: b.owner,
    delegate: b.issuer,
    cap: b.cap,
    expiresAt: b.expiresAt,
    payeePolicy: b.payeePolicy,
    period: { amount: b.perDay, periodSeconds: 86_400n },
  });
}

export function writeSandboxRoot(path: string, ctx: QmContext, d: Delegation, issuer: Address) {
  mkdirSync(dirname(path), { recursive: true });
  const out = { chainId: ctx.chainId, issuer, hash: delegationHash(d), delegation: delegationToJson(d), plain: describeDelegation(ctx, d), createdAt: new Date().toISOString() };
  writeFileSync(path, JSON.stringify(out, null, 2) + "\n");
  return out;
}
