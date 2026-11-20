/**
 * Pay an x402 resource from a delegated budget (exact / erc7710). The payment parameters come only from the
 * seller's typed PaymentRequired; the payee is confirmed against ERC-8004 before anything is signed, and the
 * price is checked against the agent's budget and an optional per-payment ceiling.
 */
import type { Address, Hex } from "viem";
import {
  QM_EXTENSION,
  caveatArgs,
  createErc7710Payment,
  delegationHash,
  fetchWithPayment,
  selectRequirement,
  type Delegation,
  type PaymentPayload,
  type PaymentRequirements,
  type QmSettleExtension,
  type SettleResponse,
} from "@quartermaster/x402-aevum/browser";
import { getBudget } from "./budget";
import type { QmContext } from "./context";
import { DEFAULT_PAYEE_POLICY, checkPayee, type PayeePolicy } from "./payee";
import type { DelegateSigner } from "./signer";

export interface PayOptions {
  /** The payer agent's authority: `[its own delegation, …, root]`. */
  chain: Delegation[];
  /** The payer agent's key (the delegate of `chain[0]`). */
  signer: DelegateSigner;
  /** Treasury whose breaker governs this payment; defaults to the root delegator. */
  realm?: Address;
  payeePolicy?: PayeePolicy;
  /** Refuse anything above this (atomic units) before signing. */
  maxAmount?: bigint;
  /** 32-byte task or invoice id bound into the payment (PurposeTag). */
  purpose?: Hex;
  init?: RequestInit;
  /** How long to keep retrying the same payment while settlement is pending (default 30 × 3 s). Retrying never pays twice. */
  pendingRetries?: number;
  pendingDelayMs?: number;
  onStatus?: (s: { stage: string; detail?: unknown }) => void;
  fetch?: typeof fetch;
}

export type PayResult =
  | {
      ok: true;
      status: number;
      body: unknown;
      tx: Hex;
      settlementId?: string;
      amount: bigint;
      payTo: Address;
      agentId: bigint;
      leafHash: Hex;
      purpose: Hex;
      payment: PaymentPayload;
      requirement: PaymentRequirements;
      settlement: SettleResponse;
    }
  | {
      ok: false;
      /** Where it stopped: before signing (policy), at the seller, or at settlement. */
      stage: "free" | "policy" | "seller" | "settlement";
      reason: string;
      status?: number;
      body?: unknown;
      requirement?: PaymentRequirements;
      settlement?: SettleResponse;
    };

export async function payX402(ctx: QmContext, url: string, o: PayOptions): Promise<PayResult> {
  let refusal: string | undefined;
  let requirement: PaymentRequirements | undefined;
  let leafHash: Hex | undefined;
  let purpose: Hex | undefined;
  let agentId: bigint | undefined;
  const paid = await fetchWithPayment(url, o.init ?? {}, {
    fetch: o.fetch,
    onStatus: o.onStatus,
    pendingRetries: o.pendingRetries ?? 30,
    pendingDelayMs: o.pendingDelayMs ?? 3_000,
    pay: async (pr) => {
      requirement = selectRequirement(pr, { network: `eip155:${ctx.chainId}`, methods: ["erc7710"] });
      if (!requirement) {
        refusal = "The seller doesn't accept delegated (erc7710) payments on this network.";
        return undefined;
      }
      const amount = BigInt(requirement.amount);
      if (o.maxAmount !== undefined && amount > o.maxAmount) {
        refusal = `The price (${amount} atomic tUSD8) is above this agent's per-payment limit (${o.maxAmount}).`;
        return undefined;
      }
      const payee = await checkPayee(ctx, requirement, o.payeePolicy ?? DEFAULT_PAYEE_POLICY);
      if (!payee.ok) {
        refusal = payee.reason;
        return undefined;
      }
      agentId = payee.agentId;
      const budget = await getBudget(ctx, o.chain);
      if (!budget.spendable) {
        refusal = `Can't spend: ${budget.blockedBy}.`;
        return undefined;
      }
      if (budget.remaining !== undefined && amount > budget.remaining) {
        refusal = `The price (${amount}) is more than the budget left (${budget.remaining}).`;
        return undefined;
      }
      const made = await createErc7710Payment({
        requirements: requirement,
        parentChain: o.chain,
        leafSigner: o.signer as Parameters<typeof createErc7710Payment>[0]["leafSigner"],
        deployment: ctx.dep,
        realm: o.realm,
        purpose: o.purpose,
        argsByEnforcer: { [ctx.dep.VerifiedPayeeEnforcer]: caveatArgs.erc8004AgentId(payee.agentId) },
        resource: pr.resource,
      });
      leafHash = delegationHash(made.leaf);
      purpose = made.purpose;
      return made.payment;
    },
  });
  const body = await paid.response
    .clone()
    .json()
    .catch(() => paid.response.text().catch(() => undefined));
  if (!paid.payment) {
    if (paid.response.status !== 402) return { ok: false, stage: "free", reason: "The resource didn't ask for payment.", status: paid.response.status, body };
    return { ok: false, stage: "policy", reason: refusal ?? "The seller's payment request couldn't be read.", status: 402, requirement };
  }
  const s = paid.settlement;
  if (paid.response.status !== 200 || !s?.success) {
    const reason = s?.errorMessage ?? (typeof body === "object" && body && "error" in body ? String((body as { error: unknown }).error) : `HTTP ${paid.response.status}`);
    return { ok: false, stage: s ? "settlement" : "seller", reason, status: paid.response.status, body, requirement, settlement: s };
  }
  const ext = s.extensions?.[QM_EXTENSION] as QmSettleExtension | undefined;
  return {
    ok: true,
    status: paid.response.status,
    body,
    tx: s.transaction as Hex,
    settlementId: s.settlementId ?? ext?.settlementId,
    amount: BigInt(requirement!.amount),
    payTo: requirement!.payTo as Address,
    agentId: agentId!,
    leafHash: leafHash!,
    purpose: purpose!,
    payment: paid.payment,
    requirement: requirement!,
    settlement: s,
  };
}
