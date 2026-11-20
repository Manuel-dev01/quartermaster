/**
 * Human approvals that live in the chain. When an agent asks for more than it may spend on its own, the CFO signs a
 * single-use root delegation from the treasury to that agent for one exact payment: tUSD8 `transfer` only, exactly
 * `amount` in total, one call, one payee (a single-leaf Merkle allowlist on VerifiedPayeeEnforcer), expiring in
 * 10 minutes, under the treasury's breaker. The payment then redeems [leaf → approval], so the CFO's signature is
 * the root of the paid chain.
 */
import { bytesToHex, getAddress, isAddressEqual, type Address, type Hex } from "viem";
import { randomBytes } from "node:crypto";
import {
  QM_EXTENSION,
  ROOT_AUTHORITY,
  TRANSFER_SELECTOR,
  TUSD8,
  caveats,
  createErc7710Payment,
  delegationHash,
  fetchWithPayment,
  payeeMerkleTree,
  selectRequirement,
  signDelegationKernel,
  type Delegation,
  type PaymentRequirements,
  type QmSettleExtension,
} from "@quartermaster/x402-aevum";
import { getBudget } from "./budget";
import type { QmContext } from "./context";
import { DEFAULT_PAYEE_POLICY, checkPayee, type PayeePolicy } from "./payee";
import type { PayResult } from "./pay";
import type { DelegateSigner } from "./signer";

export const APPROVAL_TTL_SECONDS = 600;

export interface SingleUseGrant {
  treasury: Address;
  /** The treasury's ECDSA root owner (the CFO). */
  owner: DelegateSigner;
  /** The agent that asked. */
  delegate: Address;
  payee: Address;
  amount: bigint;
  validForSeconds?: number;
  now?: bigint;
  salt?: bigint;
}

/** The CFO's approval: a root delegation good for exactly one payment of `amount` to `payee`. */
export async function grantSingleUse(ctx: QmContext, g: SingleUseGrant): Promise<Delegation> {
  if (!g.owner.sign) throw new Error("The treasury owner must be able to sign raw hashes (Kernel ERC-1271).");
  if (g.amount <= 0n) throw new Error("An approval must be for more than zero.");
  const d = ctx.dep;
  const now = g.now ?? BigInt(Math.floor(Date.now() / 1000));
  const expiresAt = now + BigInt(g.validForSeconds ?? APPROVAL_TTL_SECONDS);
  const payees = payeeMerkleTree([getAddress(g.payee)]);
  return signDelegationKernel(
    g.owner as Parameters<typeof signDelegationKernel>[0],
    {
      delegate: getAddress(g.delegate),
      delegator: getAddress(g.treasury),
      authority: ROOT_AUTHORITY,
      caveats: [
        caveats.allowedTargets(d.AllowedTargetsEnforcer, [TUSD8.address]),
        caveats.allowedMethods(d.AllowedMethodsEnforcer, [TRANSFER_SELECTOR]),
        caveats.valueLte(d.ValueLteEnforcer, 0n),
        caveats.erc20TransferAmount(d.ERC20TransferAmountEnforcer, TUSD8.address, g.amount),
        caveats.timestamp(d.TimestampEnforcer, 0n, expiresAt),
        caveats.limitedCalls(d.LimitedCallsEnforcer, 1n),
        caveats.circuitBreaker(d.CircuitBreakerEnforcer, getAddress(g.treasury)),
        caveats.verifiedPayeeMerkle(d.VerifiedPayeeEnforcer, payees.root),
      ],
      salt: g.salt ?? BigInt(bytesToHex(randomBytes(16))),
    },
    ctx.chainId,
    d.KernelDelegationManager,
  );
}

export interface ApprovedPayOptions {
  /** The CFO's single-use delegation (delegate = `signer`). */
  approval: Delegation;
  signer: DelegateSigner;
  /** What the CFO approved; the seller's live requirement must match it exactly or nothing is signed. */
  expect: { payTo: Address; amount: bigint; asset?: Address };
  payeePolicy?: PayeePolicy;
  purpose?: Hex;
  init?: RequestInit;
  onStatus?: (s: { stage: string; detail?: unknown }) => void;
  fetch?: typeof fetch;
}

/** Pay an x402 resource with an approval. Same result shape as `payX402`. */
export async function payX402Approved(ctx: QmContext, url: string, o: ApprovedPayOptions): Promise<PayResult> {
  if (!isAddressEqual(o.approval.delegate, o.signer.address)) throw new Error("This approval was granted to a different agent.");
  let refusal: string | undefined;
  let requirement: PaymentRequirements | undefined;
  let leafHash: Hex | undefined;
  let purpose: Hex | undefined;
  let agentId: bigint | undefined;
  const paid = await fetchWithPayment(url, o.init ?? {}, {
    fetch: o.fetch,
    onStatus: o.onStatus,
    pendingRetries: 30,
    pendingDelayMs: 3_000,
    pay: async (pr) => {
      requirement = selectRequirement(pr, { network: `eip155:${ctx.chainId}`, methods: ["erc7710"] });
      if (!requirement) {
        refusal = "The seller doesn't accept delegated (erc7710) payments on this network.";
        return undefined;
      }
      const amount = BigInt(requirement.amount);
      if (amount !== o.expect.amount || !isAddressEqual(requirement.payTo as Address, o.expect.payTo) || !isAddressEqual(requirement.asset as Address, o.expect.asset ?? TUSD8.address)) {
        refusal = `The seller now asks for ${amount} to ${requirement.payTo}, which isn't what the CFO approved (${o.expect.amount} to ${o.expect.payTo}).`;
        return undefined;
      }
      const payee = await checkPayee(ctx, requirement, o.payeePolicy ?? DEFAULT_PAYEE_POLICY);
      if (!payee.ok) {
        refusal = payee.reason;
        return undefined;
      }
      agentId = payee.agentId;
      const budget = await getBudget(ctx, [o.approval]);
      if (!budget.spendable) {
        refusal = `Can't use the approval: ${budget.blockedBy}.`;
        return undefined;
      }
      const made = await createErc7710Payment({
        requirements: requirement,
        parentChain: [o.approval],
        leafSigner: o.signer as Parameters<typeof createErc7710Payment>[0]["leafSigner"],
        deployment: ctx.dep,
        purpose: o.purpose,
        payeeProof: [], // single-leaf tree: the root is the payee's leaf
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
