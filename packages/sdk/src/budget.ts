/**
 * What an agent can still spend: read straight from the enforcers, so it matches what the chain will allow.
 * For a chain [leaf-most, …, root], the effective remaining budget is the smallest remaining cap on any link, and
 * nothing is spendable if any link is expired, disabled or frozen.
 */
import { getAddress, hexToBigInt, isAddressEqual, slice, type Address, type Hex } from "viem";
import { delegationHash, delegationManagerAbi, type Delegation } from "@quartermaster/x402-aevum/browser";
import { BREAKER_CODES, breakerRegistryAbi, erc20TransferAmountAbi } from "./abi";
import type { QmContext } from "./context";

export interface LinkTerms {
  cap?: bigint;
  expiresAt?: bigint;
  realm?: Address;
  period?: { amount: bigint; periodSeconds: bigint; start: bigint };
  verifiedPayee?: "erc8004" | "merkle";
}

/** Decode the caveats our SDK writes, by enforcer address. Unknown caveats are ignored (they're still enforced on chain). */
export function linkTerms(ctx: QmContext, d: Pick<Delegation, "caveats">): LinkTerms {
  const out: LinkTerms = {};
  const dep = ctx.dep;
  for (const c of d.caveats) {
    const e = getAddress(c.enforcer);
    if (isAddressEqual(e, dep.ERC20TransferAmountEnforcer) && c.terms.length === 2 + 104) out.cap = hexToBigInt(slice(c.terms, 20, 52));
    else if (isAddressEqual(e, dep.TimestampEnforcer) && c.terms.length === 2 + 64) {
      const before = hexToBigInt(slice(c.terms, 16, 32));
      if (before !== 0n) out.expiresAt = before;
    } else if (isAddressEqual(e, dep.CircuitBreakerEnforcer) && c.terms.length === 2 + 40) out.realm = getAddress(c.terms);
    else if (isAddressEqual(e, dep.ERC20PeriodTransferEnforcer) && c.terms.length === 2 + 232)
      out.period = { amount: hexToBigInt(slice(c.terms, 20, 52)), periodSeconds: hexToBigInt(slice(c.terms, 52, 84)), start: hexToBigInt(slice(c.terms, 84, 116)) };
    else if (isAddressEqual(e, dep.VerifiedPayeeEnforcer)) out.verifiedPayee = hexToBigInt(slice(c.terms, 0, 32)) === 1n ? "erc8004" : "merkle";
  }
  return out;
}

export interface LinkBudget extends LinkTerms {
  hash: Hex;
  delegator: Address;
  delegate: Address;
  spent?: bigint;
  remaining?: bigint;
  disabled: boolean;
  expired: boolean;
  /** BreakerRegistry.check code for this link (0 = ok). */
  breaker: number;
}

export interface Budget {
  links: LinkBudget[];
  /** Smallest remaining cap along the chain; undefined if no link has a cap. */
  remaining?: bigint;
  spendable: boolean;
  /** Plain-language reason when not spendable. */
  blockedBy?: string;
}

/** `chain` is leaf-most first, root last (the permission-context order). */
export async function getBudget(ctx: QmContext, chain: readonly Delegation[], now = BigInt(Math.floor(Date.now() / 1000))): Promise<Budget> {
  const dm = ctx.dep.KernelDelegationManager;
  const links = await Promise.all(
    chain.map(async (d): Promise<LinkBudget> => {
      const t = linkTerms(ctx, d);
      const hash = delegationHash(d);
      const realm = t.realm;
      const [spent, disabled, breaker] = await Promise.all([
        t.cap !== undefined ? ctx.client.readContract({ address: ctx.dep.ERC20TransferAmountEnforcer, abi: erc20TransferAmountAbi, functionName: "spentMap", args: [dm, hash] }) : Promise.resolve(undefined),
        ctx.client.readContract({ address: dm, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [hash] }) as Promise<boolean>,
        realm ? ctx.client.readContract({ address: ctx.breakerRegistry, abi: breakerRegistryAbi, functionName: "check", args: [realm, hash, d.delegator, d.delegate] }) : Promise.resolve(0),
      ]);
      return {
        ...t,
        hash,
        delegator: getAddress(d.delegator),
        delegate: getAddress(d.delegate),
        spent,
        remaining: t.cap !== undefined && spent !== undefined ? (t.cap > spent ? t.cap - spent : 0n) : undefined,
        disabled,
        expired: t.expiresAt !== undefined && t.expiresAt <= now,
        breaker: Number(breaker),
      };
    }),
  );
  const caps = links.map((l) => l.remaining).filter((x): x is bigint => x !== undefined);
  const remaining = caps.length ? caps.reduce((a, b) => (a < b ? a : b)) : undefined;
  const who = (i: number) => (i === links.length - 1 ? "the root grant" : `link ${links.length - i} (${links[i]!.delegator.slice(0, 8)}… → ${links[i]!.delegate.slice(0, 8)}…)`);
  let blockedBy: string | undefined;
  links.forEach((l, i) => {
    if (blockedBy) return;
    if (l.disabled) blockedBy = `${who(i)} has been revoked`;
    else if (l.expired) blockedBy = `${who(i)} expired`;
    else if (l.breaker !== 0) blockedBy = `${who(i)}: ${BREAKER_CODES[l.breaker] ?? `breaker code ${l.breaker}`}`;
  });
  if (!blockedBy && remaining === 0n) blockedBy = "the budget is used up";
  return { links, remaining, spendable: !blockedBy, blockedBy };
}
