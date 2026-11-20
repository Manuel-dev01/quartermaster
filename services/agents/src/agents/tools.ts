/**
 * The agents' strict tools. Inputs are zod-validated (and DeepSeek-strict on the wire). No tool takes a payee, a
 * price or an asset: those come from PaymentRequired and the ERC-8004 registry. Amounts the model does choose
 * (a sub-budget, an allowance, a fee) are budget allocations, bounded by policy here and by the caveats on chain,
 * and an escrowed fee always needs the CFO's signature.
 */
import { z } from "zod";
import { formatUnits } from "viem";
import { delegationHash } from "@quartermaster/x402-aevum";
import { defineTool, type Tool } from "../llm/index.js";
import { fmt, payForAgent } from "./pay.js";
import type { Agent, Runtime } from "./runtime.js";

/** tUSD8 number from the model → atomic units (6 decimals); rejects non-finite, negative and sub-atomic dust. */
export function toAtomic(n: number): bigint | undefined {
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) return undefined;
  const v = BigInt(Math.round(n * 1e6));
  return v > 0n ? v : undefined;
}

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

export function getBudgetTool(rt: Runtime, agent: Agent): Tool {
  return defineTool({
    name: "get_budget",
    description: "Read your remaining delegated tUSD8 budget and its limits, straight from the on-chain caveats.",
    schema: z.strictObject({}),
    run: async () => {
      const b = await rt.sdk.getBudget(rt.org.ctx, agent.chain);
      const own = b.links[0];
      return json({
        spendable: b.spendable,
        blocked_by: b.blockedBy ?? null,
        remaining: b.remaining !== undefined ? fmt(b.remaining) : "no cap",
        per_payment_limit: fmt(agent.perPayment),
        expires: own?.expiresAt ? new Date(Number(own.expiresAt) * 1000).toISOString() : null,
        payees: `ERC-8004-verified agents only (reputation ≥ ${rt.org.policy.payee.minScore})`,
        chain_depth: b.links.length,
      });
    },
  });
}

export function payTool(rt: Runtime, agent: Agent): Tool {
  return defineTool({
    name: "pay_x402",
    description:
      "Buy an x402 resource by URL from your vendor catalog. Price, payee and asset come from the vendor's payment request and are " +
      "checked against the ERC-8004 registry and your budget; you can't set them. Above your per-payment limit the request goes to the " +
      "CFO for approval (this tool waits). Returns a sanitised summary of the content and an artifact_id, or the refusal reason.",
    schema: z.strictObject({
      url: z.string().describe("A resource URL from your catalog; you may add a query string (e.g. ?topic=…)."),
      purpose: z.string().describe("Short purpose recorded on the receipt, e.g. 'market-sizing'."),
    }),
    run: async ({ url, purpose }) => json(await payForAgent(rt, agent, url, purpose)),
  });
}

export function reportTool(agent: Agent): Tool {
  return defineTool({
    name: "report",
    description: "Record your final report (call once, at the end). Then reply with the single word: done.",
    schema: z.strictObject({
      summary: z.string().describe("At most 4 sentences."),
      findings: z.array(z.string()).describe("Key figures or facts, at most 6."),
    }),
    run: ({ summary, findings }) => {
      agent.report = { summary: summary.slice(0, 1_200), findings: findings.slice(0, 6).map((f) => f.slice(0, 300)) };
      return json({ status: "recorded" });
    },
  });
}

export interface DelegateDeps {
  /** Team members Growth can delegate to, by name → address. */
  team: Record<string, `0x${string}`>;
  maxCap: bigint;
  maxHours: number;
  /** Runs the sub-agent on the new chain and returns its report. */
  spawn(name: string, chain: Agent["chain"], task: string): Promise<{ report?: Agent["report"]; payments: Agent["payments"]; stoppedBy: string }>;
  maxSpawns?: number;
  now?: () => bigint;
}

export function delegateBudgetTool(rt: Runtime, agent: Agent, d: DelegateDeps): Tool {
  const names = Object.keys(d.team) as [string, ...string[]];
  let spawns = 0;
  return defineTool({
    name: "delegate_budget",
    description:
      "Give a team member a narrower slice of your budget (a signed redelegation: free and instant) and have it do a task. " +
      "Waits for the sub-agent and returns its report.",
    schema: z.strictObject({
      to: z.enum(names).describe("Team member."),
      cap: z.number().describe("Total it may spend, in tUSD8."),
      expiry_hours: z.number().describe("Hours until the delegation expires."),
      task: z.string().describe("What the sub-agent should do."),
    }),
    run: async ({ to, cap, expiry_hours, task }) => {
      const refuse = (reason: string) => {
        rt.journal.add({ step: `delegate to ${to}`, actor: agent.name, kind: "policy", ms: 0, status: "refused", note: reason });
        return json({ status: "refused", reason });
      };
      if (spawns >= (d.maxSpawns ?? 1)) return refuse(`You've already delegated to ${to} in this run.`);
      const atomic = toAtomic(cap);
      if (atomic === undefined) return refuse("The cap must be a positive tUSD8 amount.");
      if (atomic > d.maxCap) return refuse(`A sub-budget can be at most ${fmt(d.maxCap)}.`);
      if (!(expiry_hours > 0) || expiry_hours > d.maxHours) return refuse(`The expiry must be between 0 and ${d.maxHours} hours.`);
      const budget = await rt.sdk.getBudget(rt.org.ctx, agent.chain);
      if (!budget.spendable) return refuse(`Your own budget can't be spent: ${budget.blockedBy}.`);
      if (budget.remaining !== undefined && atomic > budget.remaining) return refuse(`That's more than you have left (${fmt(budget.remaining)}).`);
      const now = (d.now ?? (() => BigInt(Math.floor(Date.now() / 1000))))();
      const parentExpiry = budget.links[0]?.expiresAt;
      let expiresAt = now + BigInt(Math.round(expiry_hours * 3600));
      if (parentExpiry !== undefined && expiresAt > parentExpiry) expiresAt = parentExpiry;
      spawns++;
      const t0 = performance.now();
      const link = await rt.sdk.redelegate(rt.org.ctx, { parent: agent.chain[0]!, signer: agent.signer, delegate: d.team[to]!, cap: atomic, expiresAt, realm: rt.org.treasury });
      rt.journal.add({
        step: `delegate ${fmt(atomic)} to ${to}`,
        actor: agent.name,
        kind: "info",
        ms: Math.round(performance.now() - t0),
        status: "signed (off-chain, free)",
        note: `link ${delegationHash(link).slice(0, 10)}…, expires ${new Date(Number(expiresAt) * 1000).toISOString()}`,
      });
      const r = await d.spawn(to, [link, ...agent.chain], task);
      const spent = r.payments.reduce((a, p) => a + p.amount, 0n);
      return json({
        status: r.report ? "done" : `finished without a report (${r.stoppedBy})`,
        delegation: delegationHash(link),
        spent: fmt(spent),
        purchases: r.payments.map((p) => ({ vendor: p.vendor, amount: formatUnits(p.amount, 6), tx: p.tx })),
        report: r.report ?? null,
      });
    },
  });
}

export interface HireInput {
  agentId: bigint;
  allowance: bigint;
  fee: bigint;
  task: string;
}

export function hireAgentTool(rt: Runtime, agent: Agent, hire: (i: HireInput) => Promise<unknown>): Tool {
  return defineTool({
    name: "hire_agent",
    description:
      "Hire an external ERC-8004 agent: an expense allowance redelegated from your budget plus a fee held in escrow, released only when " +
      "a validator approves the delivery. The fee needs the CFO's signature (this tool waits). The payee is the agent's registered wallet.",
    schema: z.strictObject({
      agent_id: z.number().describe("ERC-8004 agent id."),
      allowance: z.number().describe("Expense allowance in tUSD8, spent by the hired agent from your budget."),
      fee: z.number().describe("Fee in tUSD8, escrowed until validated delivery."),
      task: z.string().describe("The job: exactly what to deliver."),
    }),
    run: async ({ agent_id, allowance, fee, task }) => {
      const a = toAtomic(allowance);
      const f = toAtomic(fee);
      if (!Number.isInteger(agent_id) || agent_id < 0) return json({ status: "refused", reason: "agent_id must be a whole number." });
      if (a === undefined || f === undefined) return json({ status: "refused", reason: "Allowance and fee must be positive tUSD8 amounts." });
      return json(await hire({ agentId: BigInt(agent_id), allowance: a, fee: f, task: task.slice(0, 2_000) }));
    },
  });
}
