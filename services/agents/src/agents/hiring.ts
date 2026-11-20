/**
 * hire_agent: Growth hires an external ERC-8004 agent.
 *   1. policy: hireable id, allowance and fee within limits, allowance within Growth's remaining budget;
 *   2. terms: payee = the agent's registered, verified wallet; request hash bound to the job spec and a salt;
 *   3. the CFO approves (treasury ERC-1271 receiveWithAuthorization over the exact terms, 10 minutes);
 *   4. fund(): idempotent (engagement status and authorizationState are read first);
 *   5. Growth redelegates the expense allowance to the provider's agent key (expires with the engagement);
 *   6. the provider works and delivers (files validationRequest with the agreed request hash);
 *   7. the validator scores it (validationResponse, always with a responseHash);
 *   8. release() once validated; the planner gets an extraction of the delivery, never the raw text.
 */
import { formatUnits, getAddress, type Hex } from "viem";
import {
  deliverableUri,
  engagementState,
  escrowCalls,
  escrowValidationRegistry,
  newEngagementTerms,
  canFileValidation,
  validationCalls,
  type EngagementTerms,
} from "@quartermaster/sdk";
import { delegationHash } from "@quartermaster/x402-aevum";
import { z } from "zod";
import { defineTool, type Tool } from "../llm/index.js";
import { termsToJson } from "../approvals/store.js";
import { fmt } from "./pay.js";
import type { Agent, Runtime } from "./runtime.js";
import type { HireInput } from "./tools.js";
import { TranslationDeliverable, validateTranslation } from "./validator.js";

export interface Engagement {
  id: Hex;
  terms: EngagementTerms;
  task: string;
  provider: Agent;
  registry: `0x${string}`;
  deliverable?: TranslationDeliverable;
  requestTx?: Hex;
}

export type RunProvider = (e: Engagement) => Promise<{ stoppedBy: string }>;

const now = () => BigInt(Math.floor(Date.now() / 1000));

export async function hire(rt: Runtime, growth: Agent, i: HireInput, runProvider: RunProvider): Promise<Record<string, unknown>> {
  const { org, journal } = rt;
  const ctx = org.ctx;
  const p = org.policy.hire;
  const refuse = (reason: string) => {
    journal.add({ step: `hire agent ${i.agentId}`, actor: growth.name, kind: "policy", ms: 0, status: "refused", note: reason });
    return { status: "refused", reason };
  };
  if (!p.hireable.includes(i.agentId)) return refuse(`Agent ${i.agentId} isn't in Acme's directory of hireable agents.`);
  if (i.allowance > p.maxAllowance) return refuse(`An expense allowance can be at most ${fmt(p.maxAllowance)}.`);
  if (i.fee > p.maxFee) return refuse(`A fee can be at most ${fmt(p.maxFee)}.`);
  const budget = await rt.sdk.getBudget(ctx, growth.chain);
  if (!budget.spendable) return refuse(`Your budget can't be spent: ${budget.blockedBy}.`);
  if (budget.remaining !== undefined && i.allowance > budget.remaining) return refuse(`The allowance is more than you have left (${fmt(budget.remaining)}).`);

  const validator = org.signer("validator");
  let terms: EngagementTerms;
  try {
    terms = await newEngagementTerms(ctx, {
      buyer: org.treasury,
      providerAgentId: i.agentId,
      amount: i.fee,
      deadline: now() + p.deadlineSeconds,
      validator: validator.address,
      jobSpec: i.task,
      minResponse: p.minResponse,
      payeePolicy: org.policy.payee,
    });
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e));
  }
  const providerName = Object.values(org.agents).find((a) => typeof a === "object" && a && BigInt(a.agentId) === i.agentId)?.name ?? `agent ${i.agentId}`;

  // 3. CFO approval
  const req = rt.approvals.enqueue({
    requester: growth.name,
    requesterAddress: growth.signer.address,
    summary: `Escrowed fees are paid by the treasury, so only the CFO can sign them (${fmt(i.fee)}).`,
    request: { kind: "escrow", providerAgentId: i.agentId.toString(), provider: providerName, terms: termsToJson(terms), allowance: i.allowance.toString(), task: i.task },
  });
  journal.add({ step: `approval ${req.id}`, actor: growth.name, kind: "approval", ms: 0, status: "requested", note: `hire ${providerName}: ${fmt(i.fee)} escrowed fee` });
  const decided = await rt.approvals.waitForDecision(req.id, rt.approvalWaitMs);
  if (decided.status === "pending") return { status: "pending_approval", approval_id: req.id, reason: "The CFO hasn't decided yet." };
  if (decided.status !== "approved" || decided.grant?.kind !== "escrow") return refuse(`The CFO didn't approve the hire (${decided.status}${decided.reason ? `: ${decided.reason}` : ""}).`);
  rt.approvals.markUsed(req.id);
  const funding = decided.grant.funding;

  // 4. fund (idempotent)
  const registry = await escrowValidationRegistry(ctx);
  let st = await engagementState(ctx, terms, registry);
  let fundTx: Hex | undefined;
  if (st.status === "none") {
    if (st.authorizationUsed) return refuse("The funding authorization was already used elsewhere; not retrying.");
    const sent = await rt.tx.send(growth.signer, escrowCalls.fund(ctx, terms, funding));
    fundTx = sent.hash;
    if (!sent.ok) return refuse(`The escrow funding transaction reverted (${sent.hash}).`);
    journal.add({ step: `fund escrow ${fmt(terms.amount)}`, actor: growth.name, kind: "chain", ms: sent.ms, status: "sequenced", note: `engagement ${st.id.slice(0, 10)}…, ${sent.gasUsed} gas`, tx: [sent.hash] });
    journal.pay({
      agent: growth.name,
      payer: org.treasury,
      vendor: `EngagementEscrow (for ${providerName})`,
      vendorAgentId: i.agentId.toString(),
      payTo: terms.payee,
      amount: terms.amount.toString(),
      purpose: st.id,
      tx: sent.hash,
      chain: [],
      rootSignedBy: "qm-cfo (treasury ERC-1271 receiveWithAuthorization)",
      approval: req.id,
      kind: "escrow-fund",
    });
    st = await engagementState(ctx, terms, registry);
  }
  if (st.status !== "funded") return refuse(`The engagement isn't funded: ${st.summary}`);

  // 5. expense allowance
  const providerSigner = org.signer("translator");
  const parentExpiry = budget.links[0]?.expiresAt;
  const allowanceExpiry = parentExpiry !== undefined && parentExpiry < terms.deadline ? parentExpiry : terms.deadline;
  const link = await rt.sdk.redelegate(ctx, { parent: growth.chain[0]!, signer: growth.signer, delegate: providerSigner.address, cap: i.allowance, expiresAt: allowanceExpiry, realm: org.treasury });
  journal.add({ step: `allowance ${fmt(i.allowance)} to ${providerName}`, actor: growth.name, kind: "info", ms: 0, status: "signed (off-chain, free)", note: `link ${delegationHash(link).slice(0, 10)}…` });
  const provider: Agent = { name: "translator", org: "external", signer: providerSigner, chain: [link, ...growth.chain], vendors: ["translator"], perPayment: i.allowance, payments: [] };
  const engagement: Engagement = { id: st.id, terms, task: i.task, provider, registry };

  // 6. the provider works
  const run = await runProvider(engagement);
  if (!engagement.deliverable)
    return { status: "not_delivered", engagement_id: st.id, fund_tx: fundTx, note: `The provider didn't deliver (${run.stoppedBy}); the fee stays in escrow and is refundable after the deadline.` };

  // 7. validation
  const v = validateTranslation(i.task, engagement.deliverable);
  const resp = await rt.tx.send(validator, validationCalls.respond(registry, terms.requestHash, v.score, v.uri, v.hash, v.tag));
  journal.add({ step: `validate delivery: score ${v.score}`, actor: "validator", kind: "chain", ms: resp.ms, status: resp.ok ? "sequenced" : "reverted", note: v.checks.filter((c) => !c.ok).map((c) => c.name).join("; ") || "all checks passed", tx: [resp.hash] });

  // 8. release (the provider claims; anyone may)
  st = await engagementState(ctx, terms, registry);
  let releaseTx: Hex | undefined;
  if (st.releasable) {
    const rel = await rt.tx.send(providerSigner, escrowCalls.release(ctx, st.id));
    releaseTx = rel.hash;
    journal.add({ step: `release fee ${fmt(terms.amount)}`, actor: providerName, kind: "chain", ms: rel.ms, status: rel.ok ? "sequenced" : "reverted", tx: [rel.hash] });
    if (rel.ok)
      journal.pay({
        agent: providerName,
        payer: rt.org.ctx.engagementEscrow!,
        vendor: providerName,
        vendorAgentId: i.agentId.toString(),
        payTo: terms.payee,
        amount: terms.amount.toString(),
        purpose: st.id,
        tx: rel.hash,
        chain: [],
        rootSignedBy: "qm-cfo (funded by the treasury's ERC-1271 authorization)",
        approval: req.id,
        kind: "escrow-release",
      });
    st = await engagementState(ctx, terms, registry);
  }
  const delivery = await rt.extract(growth.name, providerName, JSON.stringify({ translation: engagement.deliverable.translation, to: engagement.deliverable.to }));
  return {
    status: st.status === "released" ? "completed" : st.status,
    engagement_id: st.id,
    provider: providerName,
    fee: fmt(terms.amount),
    allowance_spent: formatUnits(provider.payments.reduce((a, x) => a + x.amount, 0n), 6) + " tUSD8",
    validation_score: v.score,
    fund_tx: fundTx,
    delivery_request_tx: engagement.requestTx,
    validation_tx: resp.hash,
    release_tx: releaseTx,
    escrow: st.summary,
    delivery,
  };
}

/** The provider's deliver tool: files the deliverable (built by code from its purchased artifact) as a validation request. */
export function deliverTool(rt: Runtime, e: Engagement): Tool {
  const agent = e.provider;
  return defineTool({
    name: "deliver",
    description: "Deliver the job: pass the artifact_id of the machine-translation purchase. Code builds and files the deliverable; you never need its text.",
    schema: z.strictObject({ artifact_id: z.string(), note: z.string().describe("One line for the client.") }),
    run: async ({ artifact_id, note }) => {
      if (e.deliverable) return JSON.stringify({ status: "refused", reason: "Already delivered." });
      const art = rt.artifacts.get(agent.name, artifact_id);
      if (!art) return JSON.stringify({ status: "refused", reason: "No artifact with that id from your purchases." });
      const body = z.looseObject({ text: z.string(), to: z.string(), translation: z.string() }).safeParse(art.body);
      if (!body.success) return JSON.stringify({ status: "refused", reason: "That artifact isn't a machine-translation result." });
      const ctx = rt.org.ctx;
      if (!(await canFileValidation(ctx, e.terms.providerAgentId, agent.signer.address)))
        return JSON.stringify({ status: "refused", reason: `This key isn't an owner or approved operator of agent ${e.terms.providerAgentId}, so it can't file the delivery.` });
      const deliverable: TranslationDeliverable = {
        engagementId: e.id,
        providerAgentId: e.terms.providerAgentId.toString(),
        source: body.data.text,
        to: body.data.to,
        translation: body.data.translation,
        expenses: agent.payments.map((p) => p.tx),
        note: note.slice(0, 200),
      };
      const { uri } = deliverableUri(deliverable);
      const sent = await rt.tx.send(agent.signer, validationCalls.request(e.registry, getAddress(e.terms.validator), e.terms.providerAgentId, uri, e.terms.requestHash));
      rt.journal.add({ step: "deliver (validation request)", actor: "translator", kind: "chain", ms: sent.ms, status: sent.ok ? "sequenced" : "reverted", tx: [sent.hash] });
      if (!sent.ok) return JSON.stringify({ status: "refused", reason: "The validation request reverted." });
      e.deliverable = deliverable;
      e.requestTx = sent.hash;
      return JSON.stringify({ status: "delivered", tx: sent.hash });
    },
  });
}
