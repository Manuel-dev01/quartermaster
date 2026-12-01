/**
 * Grants are signed delegations: free and instant. Every caveat at every level is enforced when a payment
 * redeems the chain. Revocation and freezing are transactions (see `revokeCall` and the breaker calls).
 */
import { bytesToHex, encodeFunctionData, type Address, type Hex } from "viem";
import {
  ROOT_AUTHORITY,
  TRANSFER_SELECTOR,
  TUSD8,
  caveats,
  delegationHash,
  delegationManagerAbi,
  randomBytes,
  signDelegationEoa,
  signDelegationKernel,
  type Caveat,
  type Delegation,
  type UnsignedDelegation,
} from "@quartermaster/x402-aevum/browser";
import { breakerRegistryAbi } from "./abi";
import type { QmContext } from "./context";
import { DEFAULT_PAYEE_POLICY, type PayeePolicy } from "./payee";
import type { DelegateSigner } from "./signer";

export interface RootGrant {
  /** The Kernel v3.1 treasury that holds the tUSD8 (the DelegationManager is installed as its executor). */
  treasury: Address;
  /** ECDSA root owner of the treasury. */
  owner: DelegateSigner;
  delegate: Address;
  /** Lifetime cap in atomic tUSD8 (6 decimals). */
  cap: bigint;
  /** Unix seconds. */
  expiresAt: bigint;
  /** Payees must be ERC-8004-verified agents; set to null to omit (not recommended). */
  payeePolicy?: PayeePolicy | null;
  /** Optional rate limit: at most `amount` per `periodSeconds`. */
  period?: { amount: bigint; periodSeconds: bigint; start?: bigint };
  salt?: bigint;
}

export interface Redelegation {
  parent: Delegation;
  /** The parent's delegate: the agent handing on a narrower slice. */
  signer: DelegateSigner;
  delegate: Address;
  cap: bigint;
  expiresAt: bigint;
  /** Treasury whose breaker governs the branch. */
  realm: Address;
  period?: { amount: bigint; periodSeconds: bigint; start?: bigint };
  /** Extra caveats (e.g. a Merkle payee list narrower than the parent's). */
  extra?: Caveat[];
  salt?: bigint;
}

const randomSalt = () => BigInt(bytesToHex(randomBytes(16)));

export async function grantRoot(ctx: QmContext, g: RootGrant): Promise<Delegation> {
  if (!g.owner.sign) throw new Error("The treasury owner must be able to sign raw hashes (Kernel ERC-1271).");
  return signDelegationKernel(g.owner as Parameters<typeof signDelegationKernel>[0], await buildRootGrant(ctx, g), ctx.chainId, ctx.dep.KernelDelegationManager);
}

/**
 * The unsigned root grant `grantRoot` would sign: for owners that can't sign raw hashes (a browser wallet signs the
 * Kernel-wrapped digest as EIP-712 typed data instead; see `kernelV31TypedData` in @quartermaster/x402-aevum).
 */
export async function buildRootGrant(ctx: QmContext, g: Omit<RootGrant, "owner">): Promise<UnsignedDelegation> {
  const d = ctx.dep;
  const policy = g.payeePolicy === undefined ? DEFAULT_PAYEE_POLICY : g.payeePolicy;
  const cav: Caveat[] = [
    caveats.allowedTargets(d.AllowedTargetsEnforcer, [TUSD8.address]),
    caveats.allowedMethods(d.AllowedMethodsEnforcer, [TRANSFER_SELECTOR]),
    caveats.valueLte(d.ValueLteEnforcer, 0n),
    caveats.erc20TransferAmount(d.ERC20TransferAmountEnforcer, TUSD8.address, g.cap),
    caveats.timestamp(d.TimestampEnforcer, 0n, g.expiresAt),
    caveats.circuitBreaker(d.CircuitBreakerEnforcer, g.treasury),
  ];
  if (g.period) cav.push(periodCaveat(ctx, g.period, await periodStart(ctx, g.period.start)));
  if (policy) cav.push(caveats.verifiedPayeeErc8004(d.VerifiedPayeeEnforcer, ctx.verifiedPayeeRegistry, policy.minScore, policy.minCount, policy.maxAge));
  return { delegate: g.delegate, delegator: g.treasury, authority: ROOT_AUTHORITY, caveats: cav, salt: g.salt ?? randomSalt() };
}

export async function redelegate(ctx: QmContext, r: Redelegation): Promise<Delegation> {
  const d = ctx.dep;
  if (r.signer.address.toLowerCase() !== r.parent.delegate.toLowerCase()) throw new Error("Only the parent's delegate can redelegate its budget.");
  const cav: Caveat[] = [
    caveats.erc20TransferAmount(d.ERC20TransferAmountEnforcer, TUSD8.address, r.cap),
    caveats.timestamp(d.TimestampEnforcer, 0n, r.expiresAt),
    caveats.circuitBreaker(d.CircuitBreakerEnforcer, r.realm),
    ...(r.period ? [periodCaveat(ctx, r.period, await periodStart(ctx, r.period.start))] : []),
    ...(r.extra ?? []),
  ];
  return signDelegationEoa(
    r.signer as Parameters<typeof signDelegationEoa>[0],
    { delegate: r.delegate, delegator: r.signer.address, authority: delegationHash(r.parent), caveats: cav, salt: r.salt ?? randomSalt() },
    ctx.chainId,
    d.KernelDelegationManager,
  );
}

/**
 * Default period start: a minute before the earlier of the wall clock and the chain head's timestamp. The enforcer
 * refuses transfers before `startDate` (transfer-not-started), and a chain that only makes blocks when there are
 * txs (or a fresh fork) can lag the wall clock by minutes.
 */
async function periodStart(ctx: QmContext, explicit?: bigint): Promise<bigint> {
  if (explicit !== undefined) return explicit;
  const wall = BigInt(Math.floor(Date.now() / 1000));
  const head = await ctx.client.getBlock({ blockTag: "latest" }).then((b) => b.timestamp).catch(() => wall);
  return (head < wall ? head : wall) - 60n;
}

function periodCaveat(ctx: QmContext, p: { amount: bigint; periodSeconds: bigint }, start: bigint): Caveat {
  // ERC20PeriodTransferEnforcer terms: token (20) ‖ periodAmount (32) ‖ periodDuration (32) ‖ startDate (32)
  const hex = (v: bigint) => v.toString(16).padStart(64, "0");
  return {
    enforcer: ctx.dep.ERC20PeriodTransferEnforcer,
    terms: `${TUSD8.address.toLowerCase()}${hex(p.amount)}${hex(p.periodSeconds)}${hex(start)}` as Hex,
    args: "0x",
  };
}

/** Calldata for the delegator to disable a delegation (a treasury UserOp for the root; a plain tx for an EOA link). */
export function revokeCall(ctx: QmContext, d: Delegation): { to: Address; data: Hex } {
  return {
    to: ctx.dep.KernelDelegationManager,
    data: encodeFunctionData({ abi: delegationManagerAbi, functionName: "disableDelegation", args: [{ ...d, caveats: d.caveats.map((c) => ({ ...c })) }] }),
  };
}

/** Guardian (or realm) stop switches: one transaction each. */
export const breakerCalls = {
  tripDelegation: (ctx: QmContext, realm: Address, hash: Hex, reason: string) => ({
    to: ctx.breakerRegistry,
    data: encodeFunctionData({ abi: breakerRegistryAbi, functionName: "tripDelegation", args: [realm, hash, reason] }),
  }),
  quarantineAgent: (ctx: QmContext, realm: Address, agent: Address, reason: string) => ({
    to: ctx.breakerRegistry,
    data: encodeFunctionData({ abi: breakerRegistryAbi, functionName: "quarantineAgent", args: [realm, agent, reason] }),
  }),
  tripRealm: (ctx: QmContext, realm: Address, reason: string) => ({
    to: ctx.breakerRegistry,
    data: encodeFunctionData({ abi: breakerRegistryAbi, functionName: "tripRealm", args: [realm, reason] }),
  }),
};
