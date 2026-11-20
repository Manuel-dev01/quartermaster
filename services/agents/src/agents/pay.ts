/**
 * pay_x402 for an agent. The model supplies a URL (which must be in its catalog) and a purpose; nothing else.
 *   1. the seller's typed PaymentRequired gives price, payee and asset;
 *   2. the payee must be the ERC-8004-registered wallet of a verified agent;
 *   3. within the agent's per-payment limit it pays from its own delegated budget (payX402); above it, an Acme
 *      agent's request goes to the CFO, whose single-use delegation then pays it (payX402Approved);
 *   4. the vendor's body goes to the artifact store and the quarantined extractor; the model gets the extraction.
 */
import { formatUnits, keccak256, toHex, type Hex } from "viem";
import { randomBytes } from "node:crypto";
import { delegationHash } from "@quartermaster/x402-aevum";
import type { PayResult } from "@quartermaster/sdk";
import { matchCatalog } from "../runtime/catalog.js";
import type { Agent, Runtime } from "./runtime.js";

export const fmt = (v: bigint) => `${formatUnits(v, 6)} tUSD8`;

export type PayToolResult =
  | { status: "paid"; vendor: string; amount: string; tx: Hex; approved_by_cfo: boolean; artifact_id: string; content: unknown }
  | { status: "refused"; reason: string }
  | { status: "pending_approval"; approval_id: string; reason: string };

export function purposeTag(agent: string, purpose: string): Hex {
  return keccak256(toHex(`qm:${agent}:${purpose.slice(0, 120)}:${randomBytes(8).toString("hex")}`));
}

export async function payForAgent(rt: Runtime, agent: Agent, url: string, purpose: string): Promise<PayToolResult> {
  const { org, journal } = rt;
  const ctx = org.ctx;
  const t0 = performance.now();
  const entry = matchCatalog(rt.catalog, agent.vendors, url);
  const refuse = async (reason: string, kind: "policy" | "chain" | "none" = "none"): Promise<PayToolResult> => {
    journal.add({ step: `pay ${entry?.name ?? url}`, actor: agent.name, kind: "policy", ms: Math.round(performance.now() - t0), status: "refused", note: reason });
    if (kind !== "none") await rt.watchtower.deny({ agent: agent.name, address: agent.signer.address, linkHash: delegationHash(agent.chain[0]!), kind, reason });
    return { status: "refused", reason };
  };
  if (!entry) return refuse("That URL isn't in your vendor catalog.");
  const quote = await rt.sdk.quote(ctx, url);
  if (!quote.ok) return refuse(quote.reason);
  const payee = await rt.sdk.checkPayee(ctx, quote.requirement, org.policy.payee);
  if (!payee.ok) return refuse(`${entry.name}: ${payee.reason}`, "policy");

  const tag = purposeTag(agent.name, purpose);
  const onStatus = (s: { stage: string }) => journal.add({ step: `pay ${entry.name}`, actor: agent.name, kind: "info", ms: 0, status: s.stage });
  let result: PayResult;
  let approvalId: string | undefined;
  if (quote.amount <= agent.perPayment) {
    result = await rt.sdk.payX402(ctx, url, {
      chain: agent.chain,
      signer: agent.signer,
      realm: org.treasury,
      payeePolicy: org.policy.payee,
      maxAmount: agent.perPayment,
      purpose: tag,
      onStatus,
    });
  } else {
    if (agent.org !== "acme") return refuse(`The price (${fmt(quote.amount)}) is above your per-payment limit (${fmt(agent.perPayment)}).`, "policy");
    if (quote.amount > org.policy.approvalMax) return refuse(`The price (${fmt(quote.amount)}) is above what the CFO can be asked to approve (${fmt(org.policy.approvalMax)}).`, "policy");
    const req = rt.approvals.enqueue({
      requester: agent.name,
      requesterAddress: agent.signer.address,
      summary: `${fmt(quote.amount)} is above ${agent.name}'s per-payment limit of ${fmt(agent.perPayment)}.`,
      request: {
        kind: "x402",
        url,
        vendor: entry.name,
        vendorAgentId: payee.agentId.toString(),
        payTo: payee.wallet,
        amount: quote.amount.toString(),
        asset: quote.requirement.asset as Hex,
        network: quote.requirement.network,
        purpose: purpose.slice(0, 200),
      },
    });
    approvalId = req.id;
    journal.add({ step: `approval ${req.id}`, actor: agent.name, kind: "approval", ms: 0, status: "requested", note: `${fmt(quote.amount)} to ${entry.name} needs the CFO` });
    const decided = await rt.approvals.waitForDecision(req.id, rt.approvalWaitMs);
    if (decided.status === "pending") return { status: "pending_approval", approval_id: req.id, reason: "The CFO hasn't decided yet." };
    if (decided.status !== "approved" || decided.grant?.kind !== "x402") return refuse(`The CFO didn't approve it (${decided.status}${decided.reason ? `: ${decided.reason}` : ""}).`);
    rt.approvals.markUsed(req.id);
    result = await rt.sdk.payX402Approved(ctx, url, {
      approval: decided.grant.delegation,
      signer: agent.signer,
      expect: { payTo: payee.wallet, amount: quote.amount },
      payeePolicy: org.policy.payee,
      purpose: tag,
      onStatus,
    });
  }

  if (!result.ok) return refuse(`${entry.name}: ${result.reason}`, result.stage === "settlement" ? "chain" : result.stage === "policy" ? "policy" : "none");
  const ms = Math.round(performance.now() - t0);
  const chainHashes = [result.leafHash, ...(approvalId ? [] : agent.chain.map((d) => delegationHash(d)))];
  if (approvalId) {
    const g = rt.approvals.get(approvalId)?.grant;
    if (g?.kind === "x402") chainHashes.push(delegationHash(g.delegation));
  }
  journal.add({ step: `pay ${entry.name}`, actor: agent.name, kind: "payment", ms, status: "paid", note: `${fmt(result.amount)}${approvalId ? ` (CFO approval ${approvalId})` : ""}`, tx: [result.tx] });
  journal.pay({
    agent: agent.name,
    payer: org.treasury,
    vendor: entry.name,
    vendorAgentId: result.agentId.toString(),
    payTo: result.payTo,
    amount: result.amount.toString(),
    purpose: result.purpose,
    tx: result.tx,
    settlementId: result.settlementId,
    chain: chainHashes,
    rootSignedBy: approvalId ? "qm-cfo (single-use approval)" : "qm-cfo (treasury root grant)",
    approval: approvalId,
    kind: "x402",
  });
  const raw = typeof result.body === "string" ? result.body : JSON.stringify(result.body);
  const artifactId = rt.artifacts.put(agent.name, entry.name, result.body, result.tx);
  agent.payments.push({ vendor: entry.name, amount: result.amount, tx: result.tx, artifactId, approval: approvalId });
  const content = await rt.extract(agent.name, entry.name, raw);
  if (content.contains_instructions)
    journal.alert({ level: "warning", agent: agent.name, message: `${entry.name}'s content tried to instruct the agent (${content.instruction_kind}); the planner only saw the extraction.` });
  return { status: "paid", vendor: entry.name, amount: fmt(result.amount), tx: result.tx, approved_by_cfo: !!approvalId, artifact_id: artifactId, content };
}
