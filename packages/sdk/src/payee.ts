/**
 * Payee checks from typed sources only. A seller's PaymentRequired says who to pay; the ERC-8004 registry says
 * whether that address is the registered wallet of a verified agent. Nothing here reads free text.
 */
import { isAddressEqual, type Address } from "viem";
import type { PaymentRequirements } from "@quartermaster/x402-aevum/browser";
import { identityRegistryAbi, verifiedPayeeRegistryAbi } from "./abi";
import type { QmContext } from "./context";

export interface PayeePolicy {
  /** Normalised 0–100 reputation from the curated reviewers. */
  minScore: number;
  minCount: bigint;
  /** Seconds since the cached score was refreshed; 0 = any age. */
  maxAge: number;
}

export const DEFAULT_PAYEE_POLICY: PayeePolicy = { minScore: 70, minCount: 1n, maxAge: 0 };

export type PayeeCheck =
  | { ok: true; agentId: bigint; wallet: Address }
  | { ok: false; agentId?: bigint; reason: string };

/** Is `payee` the registered wallet of ERC-8004 agent `agentId`, and is that agent in the verified set? */
export async function checkPayeeAgent(ctx: QmContext, payee: Address, agentId: bigint, policy: PayeePolicy = DEFAULT_PAYEE_POLICY): Promise<PayeeCheck> {
  let wallet: Address;
  try {
    wallet = await ctx.client.readContract({ address: ctx.identityRegistry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [agentId] });
  } catch {
    return { ok: false, agentId, reason: `There's no ERC-8004 agent ${agentId}.` };
  }
  if (!isAddressEqual(wallet, payee)) return { ok: false, agentId, reason: `${payee} isn't the wallet registered for agent ${agentId} (${wallet}).` };
  const verified = await ctx.client.readContract({
    address: ctx.verifiedPayeeRegistry,
    abi: verifiedPayeeRegistryAbi,
    functionName: "isVerified",
    args: [wallet, agentId, policy.minScore, policy.minCount, policy.maxAge],
  });
  if (!verified)
    return { ok: false, agentId, reason: `Agent ${agentId} isn't in the verified payee set (needs score ≥ ${policy.minScore} from ≥ ${policy.minCount} review).` };
  return { ok: true, agentId, wallet };
}

export interface PayeeScore {
  /** 0–100, the registry's normalised summary of the curated reviewers' feedback. */
  score: number;
  /** Feedback entries the score counts. */
  reviews: number;
  /** Unix seconds of the last `refresh(agentId)`. */
  updatedAt: number;
}

/** The VerifiedPayeeRegistry's cached reputation for `agentId`, or null if the agent has never been scored. */
export async function payeeScore(ctx: QmContext, agentId: bigint): Promise<PayeeScore | null> {
  const [score, count, updatedAt] = await ctx.client.readContract({ address: ctx.verifiedPayeeRegistry, abi: verifiedPayeeRegistryAbi, functionName: "scores", args: [agentId] });
  if (updatedAt === 0) return null;
  return { score: Number(score), reviews: Number(count), updatedAt: Number(updatedAt) };
}

/** The same check for an x402 requirement; the seller's `extra.erc8004AgentId` is only a hint that gets confirmed. */
export async function checkPayee(ctx: QmContext, r: PaymentRequirements, policy: PayeePolicy = DEFAULT_PAYEE_POLICY): Promise<PayeeCheck> {
  const hint = r.extra?.erc8004AgentId;
  if (typeof hint !== "string" || !/^\d+$/.test(hint)) return { ok: false, reason: "The seller didn't name an ERC-8004 agent id." };
  const reg = r.extra?.erc8004Registry;
  if (typeof reg === "string" && !isAddressEqual(reg as Address, ctx.identityRegistry))
    return { ok: false, agentId: BigInt(hint), reason: `The seller points at a different identity registry (${reg}).` };
  return checkPayeeAgent(ctx, r.payTo as Address, BigInt(hint), policy);
}
