/**
 * Pre-sign policy: decode the delegation an agent wants signed and the chain it extends, and refuse anything the
 * on-chain caveats would refuse (or that would widen authority) before a signature exists. It fails fast and saves
 * gas; the chain still enforces every caveat at every level, so this is a second line, never the only one.
 *
 * Checks, cheapest first: EIP-712 domain → delegator is the agent → not a root grant → only our enforcers →
 * parent chain known and addressed to the agent → breaker caveat kept (same realm) → a verified-payee caveat
 * somewhere in the chain → a tUSD8 cap within every ancestor's cap → expiry within the chain's → period within the
 * parent's → per-payment limit (payment leaves) or redelegation rules → live budget (revoked, expired, tripped,
 * quarantined, used up, or less left than the cap).
 */
import { getAddress, isAddressEqual, slice, type Address, type Hex } from "viem";
import { z } from "zod";
import { linkTerms, type Budget, type LinkTerms, type QmContext } from "@quartermaster/sdk";
import type { TxPolicy } from "./txpolicy";
import { DELEGATION_MANAGER_DOMAIN, ROOT_AUTHORITY, delegationHash, type Delegation, type Deployment, type UnsignedDelegation } from "@quartermaster/x402-aevum";

export const MAX_CHAIN_DEPTH = 8;

export type RefusalCode =
  | "bad-request"
  | "wrong-domain"
  | "not-delegator"
  | "root-grant"
  | "unknown-caveat"
  | "unknown-parent"
  | "not-parent-delegate"
  | "chain-too-deep"
  | "breaker-dropped"
  | "breaker-realm-mismatch"
  | "payee-dropped"
  | "no-cap"
  | "wrong-token"
  | "over-parent-cap"
  | "no-expiry"
  | "already-expired"
  | "outlives-parent"
  | "over-parent-period"
  | "over-payment-limit"
  | "redelegation-not-allowed"
  | "over-redelegation-limit"
  | "budget-blocked"
  | "over-budget"
  | "rate-limited"
  | "not-kernel-owner"
  | "unknown-agent"
  | "budget-unavailable";

export interface Refusal {
  ok: false;
  code: RefusalCode;
  /** Plain language, safe to show a human or an LLM. */
  reason: string;
  realm?: Address;
  delegationHash?: Hex;
}
export type Verdict = { ok: true; child: UnsignedDelegation; hash: Hex; realm: Address; kind: "payment" | "redelegation"; chain: Delegation[] } | Refusal;

export interface AgentPolicy {
  /** Largest single payment leaf (atomic tUSD8, 6 decimals). */
  perPaymentLimit: bigint;
  /** May this agent hand budget on to another agent? */
  allowRedelegation: boolean;
  /** Largest cap on a redelegation (atomic). Unset: bounded only by the parent. */
  maxRedelegationCap?: bigint;
  /** Signatures per minute (sustained) and burst. */
  ratePerMinute: number;
  burst: number;
  /** Transactions this key may sign via POST /sign-tx (contracts, functions, value and gas caps). Unset: none. */
  tx?: TxPolicy;
}

export const DEFAULT_POLICY: AgentPolicy = { perPaymentLimit: 2_000_000n, allowRedelegation: true, ratePerMinute: 30, burst: 10 };

export interface PolicyEnv {
  dep: Deployment;
  chainId: number;
  /** Facilitator relayers: a delegation to one of these is a payment leaf. */
  redeemers: readonly Address[];
  now?: () => bigint;
}

const fmt = (atomic: bigint) => {
  const s = atomic.toString().padStart(7, "0");
  const whole = s.slice(0, -6);
  const frac = s.slice(-6).replace(/0+$/, "");
  return `${whole}${frac ? "." + frac : ""} tUSD8`;
};
const short = (h: string) => `${h.slice(0, 10)}…`;
const refuse = (code: RefusalCode, reason: string, extra: Partial<Refusal> = {}): Refusal => ({ ok: false, code, reason, ...extra });

// ---------------------------------------------------------------- typed-data parsing

const hexRe = /^0x[0-9a-fA-F]*$/;
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => getAddress(s));
const bigintish = z.union([z.bigint(), z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform((v) => BigInt(v));

/** What the client sends: the EIP-712 typed data viem would sign (bigints as decimal strings over the wire). */
export const delegationTypedDataSchema = z.object({
  domain: z.object({ name: z.string(), version: z.string(), chainId: bigintish, verifyingContract: addr }),
  primaryType: z.literal("Delegation"),
  types: z.unknown().optional(),
  message: z.object({
    delegate: addr,
    delegator: addr,
    authority: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
    caveats: z.array(z.object({ enforcer: addr, terms: z.string().regex(hexRe) })).max(32),
    salt: bigintish,
  }),
});

/**
 * Turn a typed-data request into the delegation it would authorise. The signer re-derives the typed data from this
 * (it never signs the client's `types`), so only `Delegation` structs under our DelegationManager domain can be signed.
 */
export function parseDelegationRequest(td: unknown, env: PolicyEnv): { ok: true; child: UnsignedDelegation } | Refusal {
  const p = delegationTypedDataSchema.safeParse(td);
  if (!p.success) return refuse("bad-request", "This signer only signs ERC-7710 Delegation typed data, and the request isn't one.");
  const { domain, message } = p.data;
  if (domain.name !== DELEGATION_MANAGER_DOMAIN.name || domain.version !== DELEGATION_MANAGER_DOMAIN.version)
    return refuse("wrong-domain", `The typed data is for "${domain.name}" v${domain.version}, not the DelegationManager.`);
  if (domain.chainId !== BigInt(env.chainId)) return refuse("wrong-domain", `The typed data is for chain ${domain.chainId}, but this signer signs for chain ${env.chainId}.`);
  if (!isAddressEqual(domain.verifyingContract, env.dep.KernelDelegationManager))
    return refuse("wrong-domain", `The typed data names DelegationManager ${domain.verifyingContract}, not ours (${env.dep.KernelDelegationManager}).`);
  return {
    ok: true,
    child: {
      delegate: message.delegate,
      delegator: message.delegator,
      authority: message.authority as Hex,
      caveats: message.caveats.map((c) => ({ enforcer: c.enforcer, terms: c.terms.toLowerCase() as Hex, args: "0x" as Hex })),
      salt: message.salt,
    },
  };
}

// ---------------------------------------------------------------- chain resolution

export type DelegationLookup = (hash: Hex) => Delegation | undefined;

/** `[parent, …, root]` for a child whose authority is `authority`, from delegations the signer knows. */
export function resolveChain(authority: Hex, lookup: DelegationLookup): { ok: true; chain: Delegation[] } | Refusal {
  const chain: Delegation[] = [];
  let next = authority;
  while (next.toLowerCase() !== ROOT_AUTHORITY) {
    if (chain.length >= MAX_CHAIN_DEPTH) return refuse("chain-too-deep", `Chains deeper than ${MAX_CHAIN_DEPTH} links aren't signed.`);
    const d = lookup(next);
    if (!d)
      return refuse(
        "unknown-parent",
        chain.length === 0
          ? `I don't know the delegation this one extends (${short(next)}). Register the agent's grant with the signer first.`
          : `An ancestor of this delegation (${short(next)}) isn't registered with the signer.`,
      );
    if (chain.length > 0 && !isAddressEqual(chain[chain.length - 1]!.delegator, d.delegate))
      return refuse("unknown-parent", `The registered chain is broken at ${short(next)}: its delegate didn't sign the link below it.`);
    chain.push(d);
    next = d.authority;
  }
  return { ok: true, chain };
}

// ---------------------------------------------------------------- the check

function knownEnforcers(dep: Deployment): Address[] {
  return [
    dep.AllowedTargetsEnforcer,
    dep.AllowedMethodsEnforcer,
    dep.ValueLteEnforcer,
    dep.ERC20TransferAmountEnforcer,
    dep.ERC20PeriodTransferEnforcer,
    dep.TimestampEnforcer,
    dep.LimitedCallsEnforcer,
    dep.RedeemerEnforcer,
    dep.CircuitBreakerEnforcer,
    dep.PurposeTagEnforcer,
    dep.VerifiedPayeeEnforcer,
  ].map((a) => getAddress(a));
}

/** The treasury whose breaker governs a chain: the root's breaker realm, else the root delegator. */
export function chainRealm(env: PolicyEnv, chain: readonly Pick<Delegation, "caveats" | "delegator">[]): Address {
  const root = chain[chain.length - 1]!;
  return linkTerms({ dep: env.dep } as QmContext, root).realm ?? getAddress(root.delegator);
}

export interface CheckInput {
  env: PolicyEnv;
  policy: AgentPolicy;
  /** The agent's own address (from the vault). */
  agent: Address;
  child: UnsignedDelegation;
  lookup: DelegationLookup;
  /** Live budget of `[parent, …, root]` (the SDK's getBudget). */
  budgetOf: (chain: Delegation[]) => Promise<Budget>;
}

/** Everything that needs no RPC. Returns the resolved chain for the live check. */
export function staticCheck(i: Omit<CheckInput, "budgetOf">): Verdict {
  const { env, policy, agent, child } = i;
  const ctx = { dep: env.dep } as QmContext;
  const hash = delegationHash(child);
  const tag = (r: Refusal, realm?: Address): Refusal => ({ ...r, delegationHash: hash, realm: r.realm ?? realm });

  if (!isAddressEqual(child.delegator, agent)) return tag(refuse("not-delegator", `This delegation's delegator is ${child.delegator}, not this agent (${agent}).`));
  if (child.authority.toLowerCase() === ROOT_AUTHORITY)
    return tag(refuse("root-grant", "Agents can't sign root grants; only the treasury (through its owner) can."));
  const known = knownEnforcers(env.dep);
  const unknown = child.caveats.find((c) => !known.some((k) => isAddressEqual(k, c.enforcer)));
  if (unknown) return tag(refuse("unknown-caveat", `Caveat enforcer ${unknown.enforcer} isn't one of Quartermaster's deployed enforcers.`));

  const resolved = resolveChain(child.authority, i.lookup);
  if (!resolved.ok) return tag(resolved);
  const chain = resolved.chain;
  const parent = chain[0]!;
  const realm = chainRealm(env, chain);
  if (!isAddressEqual(parent.delegate, agent))
    return tag(refuse("not-parent-delegate", `The parent delegation ${short(delegationHash(parent))} was granted to ${parent.delegate}, not this agent.`), realm);

  const t = linkTerms(ctx, child);
  const anc: LinkTerms[] = chain.map((d) => linkTerms(ctx, d));
  const isPayment = child.caveats.some((c) => isAddressEqual(c.enforcer, env.dep.RedeemerEnforcer)) || env.redeemers.some((r) => isAddressEqual(r, child.delegate));

  // breaker: every link must carry it, on the same realm, so a guardian can stop this branch by its hash
  if (!t.realm) return tag(refuse("breaker-dropped", "The delegation drops the circuit-breaker caveat, so a guardian couldn't freeze it."), realm);
  if (!isAddressEqual(t.realm, realm))
    return tag(refuse("breaker-realm-mismatch", `The circuit breaker points at ${t.realm}, but this budget belongs to treasury ${realm}.`), realm);

  // payee: the chain must require verified payees somewhere (caveats at every level apply on redemption)
  if (!t.verifiedPayee && !anc.some((a) => a.verifiedPayee))
    return tag(refuse("payee-dropped", "No link in this chain requires a verified (ERC-8004 or allowlisted) payee, so it could pay anyone."), realm);

  // cap: tUSD8 only, within every ancestor's cap
  const capCaveat = child.caveats.find((c) => isAddressEqual(c.enforcer, env.dep.ERC20TransferAmountEnforcer));
  if (t.cap === undefined || !capCaveat) return tag(refuse("no-cap", "The delegation has no spending cap (ERC20TransferAmount)."), realm);
  const token = getAddress(slice(capCaveat.terms, 0, 20));
  if (!isAddressEqual(token, env.dep.tUSD8)) return tag(refuse("wrong-token", `The cap is on token ${token}, not tUSD8.`), realm);
  const ancCaps = anc.map((a) => a.cap).filter((c): c is bigint => c !== undefined);
  const parentCap = ancCaps.length ? ancCaps.reduce((a, b) => (a < b ? a : b)) : undefined;
  if (parentCap !== undefined && t.cap > parentCap)
    return tag(refuse("over-parent-cap", `The cap (${fmt(t.cap)}) is more than the parent allows (${fmt(parentCap)}).`), realm);

  // expiry
  const now = (env.now ?? (() => BigInt(Math.floor(Date.now() / 1000))))();
  const ancExp = anc.map((a) => a.expiresAt).filter((e): e is bigint => e !== undefined);
  const chainExpiry = ancExp.length ? ancExp.reduce((a, b) => (a < b ? a : b)) : undefined;
  if (t.expiresAt === undefined && !isPayment) return tag(refuse("no-expiry", "A redelegation must expire (Timestamp caveat)."), realm);
  if (t.expiresAt !== undefined && t.expiresAt <= now) return tag(refuse("already-expired", "The delegation's expiry is already in the past."), realm);
  if (t.expiresAt !== undefined && chainExpiry !== undefined && t.expiresAt > chainExpiry)
    return tag(
      refuse("outlives-parent", `The delegation would expire at ${new Date(Number(t.expiresAt) * 1000).toISOString()}, after its parent (${new Date(Number(chainExpiry) * 1000).toISOString()}).`),
      realm,
    );

  // period: no faster than any ancestor's rate limit
  const ancPeriods = anc.map((a) => a.period).filter((p): p is NonNullable<LinkTerms["period"]> => p !== undefined);
  if (t.period) {
    const tighter = ancPeriods.find((p) => t.period!.amount * p.periodSeconds > p.amount * t.period!.periodSeconds);
    if (tighter)
      return tag(
        refuse("over-parent-period", `The rate limit (${fmt(t.period.amount)} per ${t.period.periodSeconds} s) is looser than the parent's (${fmt(tighter.amount)} per ${tighter.periodSeconds} s).`),
        realm,
      );
  }

  if (isPayment) {
    if (t.cap > policy.perPaymentLimit)
      return tag(refuse("over-payment-limit", `The payment (${fmt(t.cap)}) is above this agent's per-payment limit (${fmt(policy.perPaymentLimit)}).`), realm);
  } else {
    if (!policy.allowRedelegation) return tag(refuse("redelegation-not-allowed", "This agent isn't allowed to hand its budget on to other agents."), realm);
    if (policy.maxRedelegationCap !== undefined && t.cap > policy.maxRedelegationCap)
      return tag(refuse("over-redelegation-limit", `The redelegated cap (${fmt(t.cap)}) is above this agent's redelegation limit (${fmt(policy.maxRedelegationCap)}).`), realm);
  }
  return { ok: true, child, hash, realm, kind: isPayment ? "payment" : "redelegation", chain };
}

/** Static checks, then the live budget along the chain. */
export async function checkDelegation(i: CheckInput): Promise<Verdict> {
  const v = staticCheck(i);
  if (!v.ok) return v;
  let budget: Budget;
  try {
    budget = await i.budgetOf(v.chain);
  } catch {
    return refuse("budget-unavailable", "I couldn't read the budget from the chain right now, so I won't sign. Try again shortly.", { realm: v.realm, delegationHash: v.hash });
  }
  if (!budget.spendable) return refuse("budget-blocked", `The budget is blocked: ${budget.blockedBy ?? "unknown reason"}.`, { realm: v.realm, delegationHash: v.hash });
  const cap = linkTerms({ dep: i.env.dep } as QmContext, v.child).cap!;
  if (budget.remaining !== undefined && cap > budget.remaining)
    return refuse("over-budget", `The cap (${fmt(cap)}) is more than the budget left (${fmt(budget.remaining)}).`, { realm: v.realm, delegationHash: v.hash });
  return v;
}

/** Best-effort realm of a request that failed early (for the watchtower report). No RPC. */
export function realmHint(env: PolicyEnv, child: UnsignedDelegation | undefined, lookup: DelegationLookup): Address | undefined {
  if (!child) return undefined;
  const t = linkTerms({ dep: env.dep } as QmContext, child);
  if (t.realm) return t.realm;
  const r = resolveChain(child.authority, lookup);
  return r.ok && r.chain.length ? chainRealm(env, r.chain) : undefined;
}

