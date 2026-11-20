/**
 * The CFO's side of an approval. Before signing, every typed field is checked again against the chain (payee is the
 * registered, verified wallet; buyer is our treasury), and the CFO signs exactly one thing:
 *  - x402: a single-use root delegation from the treasury to the requesting agent (exact payee and amount, one call,
 *    10-minute expiry, under the treasury's breaker), so the CFO's signature is the root of the paid chain;
 *  - escrow: the treasury's ERC-1271 `receiveWithAuthorization` for the engagement (nonce = engagementId(terms),
 *    which commits to payee, amount, validator, threshold and deadline), valid for 10 minutes.
 */
import { formatUnits, getAddress, isAddressEqual, type Address } from "viem";
import {
  APPROVAL_TTL_SECONDS,
  checkPayeeAgent,
  describeDelegation,
  engagementId,
  grantSingleUse,
  providerWallet,
  signEscrowFunding,
  type DelegateSigner,
  type PayeePolicy,
  type QmContext,
} from "@quartermaster/sdk";
import { delegationHash } from "@quartermaster/x402-aevum";
import { termsFromJson, type ApprovalRecord, type ApprovalStore } from "./store.js";

export interface ApproverDeps {
  ctx: QmContext;
  treasury: Address;
  cfo: DelegateSigner;
  payeePolicy: PayeePolicy;
  ttlSeconds?: number;
  /** Who's signing, for the record (e.g. "qm-cfo (CLI)"). */
  by: string;
}

const tusd = (v: string | bigint) => `${formatUnits(BigInt(v), 6)} tUSD8`;

export function describeRequest(r: ApprovalRecord): string[] {
  const q = r.request;
  const head = `${r.id} [${r.status}] from ${r.requester} (${r.requesterAddress}), ${new Date(r.createdAt).toISOString()}`;
  if (q.kind === "x402")
    return [head, `  Pay ${tusd(q.amount)} to ${q.vendor} (ERC-8004 agent ${q.vendorAgentId}, wallet ${q.payTo}) for ${q.url}`, `  Purpose: ${q.purpose}`, `  Why it needs you: ${r.summary}`];
  const t = termsFromJson(q.terms);
  return [
    head,
    `  Hire ${q.provider} (ERC-8004 agent ${q.providerAgentId}, wallet ${t.payee}): fee ${tusd(t.amount)} into escrow, plus a ${tusd(q.allowance)} expense allowance from Growth's budget`,
    `  Released only when validator ${t.validator} scores the delivery ≥ ${t.minResponse}; refundable after ${new Date(Number(t.deadline) * 1000).toISOString()}`,
    `  Task: ${q.task.slice(0, 200)}`,
    `  Why it needs you: ${r.summary}`,
  ];
}

export async function approveRequest(store: ApprovalStore, id: string, d: ApproverDeps): Promise<ApprovalRecord> {
  const r = store.get(id);
  if (!r) throw new Error(`No approval request ${id}.`);
  if (r.status !== "pending") throw new Error(`Approval ${id} is ${r.status}, not pending.`);
  const ttl = d.ttlSeconds ?? APPROVAL_TTL_SECONDS;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const q = r.request;
  if (q.kind === "x402") {
    const payee = await checkPayeeAgent(d.ctx, getAddress(q.payTo), BigInt(q.vendorAgentId), d.payeePolicy);
    if (!payee.ok) throw new Error(`Not signing: ${payee.reason}`);
    const delegation = await grantSingleUse(d.ctx, {
      treasury: d.treasury,
      owner: d.cfo,
      delegate: r.requesterAddress,
      payee: payee.wallet,
      amount: BigInt(q.amount),
      validForSeconds: ttl,
      now,
    });
    return store.approve(id, { kind: "x402", delegation }, d.by, Number(now + BigInt(ttl)) * 1000);
  }
  const t = termsFromJson(q.terms);
  if (!isAddressEqual(t.buyer, d.treasury)) throw new Error(`Not signing: the engagement's buyer ${t.buyer} isn't this treasury.`);
  const wallet = await providerWallet(d.ctx, t.providerAgentId, d.payeePolicy);
  if (!isAddressEqual(wallet, t.payee)) throw new Error(`Not signing: ${t.payee} isn't agent ${t.providerAgentId}'s registered wallet (${wallet}).`);
  if (t.deadline <= now) throw new Error("Not signing: the engagement deadline has passed.");
  const funding = await signEscrowFunding(d.ctx, t, { owner: d.cfo, kind: "kernel", validForSeconds: ttl, now });
  if (funding.nonce !== engagementId(d.ctx, t)) throw new Error("Internal error: the funding nonce isn't the engagement id.");
  return store.approve(id, { kind: "escrow", funding }, d.by, Number(funding.validBefore) * 1000);
}

/** Plain-language description of a signed grant, for the CLI and the evidence. */
export function describeGrant(ctx: QmContext, r: ApprovalRecord): string[] {
  if (!r.grant) return [];
  if (r.grant.kind === "x402") return [`single-use delegation ${delegationHash(r.grant.delegation)}`, ...describeDelegation(ctx, r.grant.delegation)];
  return [
    `treasury ERC-1271 receiveWithAuthorization, nonce (engagement id) ${r.grant.funding.nonce}`,
    `valid until ${new Date(Number(r.grant.funding.validBefore) * 1000).toISOString()}`,
  ];
}
