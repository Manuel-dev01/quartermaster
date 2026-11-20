/**
 * The policy assistant (`POST /api/policy/preview`): DeepSeek (deepseek-flash, thinking off, one forced strict tool)
 * turns a sentence ("Give Research $5 a day for data vendors, 24 hours") into the PolicyPreview shape. The model's
 * output is zod-validated, then checked deterministically: limits are clamped, inconsistencies become warnings, and
 * the parent's live budget (if given) is compared on chain. The plain-English lines are generated here, not by the
 * model. Nothing is ever signed: the human reviews and signs in the console.
 */
import { formatUnits, parseUnits } from "viem";
import { z } from "zod";
import { getBudget, linkTerms, type QmContext } from "@quartermaster/sdk";
import type { PolicyPreview } from "@quartermaster/api";
import { MODELS, strictJsonSchema, withRetry } from "@quartermaster/agents";
import type { Registry } from "./registry";
import { HttpError } from "./util";

/** The slice of the openai SDK client we use (DeepSeek speaks the Chat Completions format). */
export interface ChatClient {
  chat: { completions: { create(params: never): Promise<{ choices: { message: { tool_calls?: { type: string; function: { name: string; arguments: string } }[] } }[] }> } };
}

/** What the model fills in. Flat and non-null (DeepSeek strict mode): "" / 0 mean "none". */
export const ModelPolicy = z.strictObject({
  delegate_label: z.string().describe("Who receives the budget, e.g. 'Research agent'. Use 'Agent' if not stated."),
  cap_tusd8: z.string().describe("Total budget in tUSD8 as a decimal string, e.g. '5' or '0.25'. 1 tUSD8 = 1 US dollar."),
  period_amount_tusd8: z.string().describe("Rate limit per period in tUSD8 ('' if the text sets no per-day/week limit)."),
  period_seconds: z.number().int().describe("Length of that period in seconds (86400 = a day, 604800 = a week; 0 if none)."),
  expires_in_seconds: z.number().int().describe("How long the grant lasts, in seconds (default 604800 = 7 days if not stated)."),
  max_per_payment_tusd8: z.string().describe("Largest single payment in tUSD8 ('' if not stated)."),
  payees: z.enum(["erc8004-verified", "listed"]).describe("'listed' only if the text names specific payees; otherwise 'erc8004-verified'."),
  min_reputation: z.number().int().describe("Minimum ERC-8004 reputation 0-100 for payees (default 80)."),
});
export type ModelPolicy = z.infer<typeof ModelPolicy>;

const SYSTEM = `You turn a finance manager's sentence into a spending policy for an AI agent's budget.
Amounts are in tUSD8, a test dollar: "$5" means 5 tUSD8. Never invent payee addresses. If the text gives a per-day or
per-week amount and no total, use the per-period amount times the number of periods in the duration as the total.
If something isn't stated, use the defaults in the field descriptions. Always answer by calling propose_policy.`;

const MIN_EXPIRY = 60;
const MAX_EXPIRY = 365 * 86_400;
const AMOUNT = /^\d{1,9}(\.\d{1,6})?$/;

export interface PolicyDeps {
  llm?: ChatClient;
  ctx: QmContext;
  registry: Registry;
  model?: string;
}

const t = (v: bigint) => `${formatUnits(v, 6)} tUSD8`;
const dur = (s: number) => (s % 86_400 === 0 ? `${s / 86_400} day(s)` : s % 3_600 === 0 ? `${s / 3_600} hour(s)` : `${s} s`);

export async function askModel(llm: ChatClient, text: string, model: string = MODELS.worker): Promise<ModelPolicy> {
  const res = await withRetry(() =>
    llm.chat.completions.create({
      model,
      max_tokens: 600,
      temperature: 0,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: `<policy_request>\n${text}\n</policy_request>` },
      ],
      tools: [{ type: "function", function: { name: "propose_policy", description: "Propose the structured spending policy.", parameters: strictJsonSchema(ModelPolicy), strict: true } }],
      tool_choice: { type: "function", function: { name: "propose_policy" } },
      thinking: { type: "disabled" },
    } as never),
  );
  const call = res.choices[0]?.message.tool_calls?.[0];
  if (!call || call.type !== "function") throw new HttpError(502, "The policy assistant didn't return a policy; try rephrasing.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.function.arguments);
  } catch {
    throw new HttpError(502, "The policy assistant returned something unreadable; try rephrasing.");
  }
  const p = ModelPolicy.safeParse(parsed);
  if (!p.success) throw new HttpError(502, "The policy assistant's answer didn't fit the policy shape; try rephrasing.");
  return p.data;
}

/** Deterministic part: model output → PolicyPreview with warnings (exported for tests). */
export async function finish(d: PolicyDeps, m: ModelPolicy, parent?: string): Promise<PolicyPreview> {
  const warnings: string[] = [];
  const amount = (s: string, what: string): bigint | null => {
    const v = s.trim().replace(/^\$/, "");
    if (!v) return null;
    if (!AMOUNT.test(v)) {
      warnings.push(`I couldn't read the ${what} ("${s}"), so I left it out.`);
      return null;
    }
    return parseUnits(v, 6);
  };
  const cap = amount(m.cap_tusd8, "total cap");
  if (cap === null || cap === 0n) throw new HttpError(422, "I couldn't find a budget amount in that. Say how much, e.g. \"$5 a day for a week\".");
  let periodAmount = amount(m.period_amount_tusd8, "per-period limit");
  let periodSeconds = m.period_seconds;
  if (periodAmount !== null && periodSeconds <= 0) {
    warnings.push("There's a per-period amount but no period length; I assumed a day.");
    periodSeconds = 86_400;
  }
  if (periodAmount === null && periodSeconds > 0) periodSeconds = 0;
  if (periodAmount !== null && periodAmount > cap) warnings.push(`The per-period limit (${t(periodAmount)}) is above the total cap (${t(cap)}); the cap binds first.`);
  if (periodAmount === 0n) periodAmount = null;
  let expires = m.expires_in_seconds;
  if (expires < MIN_EXPIRY) {
    warnings.push(`An expiry under a minute isn't useful; I set ${dur(MIN_EXPIRY)}.`);
    expires = MIN_EXPIRY;
  }
  if (expires > MAX_EXPIRY) {
    warnings.push("Grants are limited to a year; I set 365 days.");
    expires = MAX_EXPIRY;
  }
  const maxPer = amount(m.max_per_payment_tusd8, "per-payment limit");
  if (maxPer !== null && maxPer > cap) warnings.push(`The per-payment limit (${t(maxPer)}) is above the total cap (${t(cap)}).`);
  if (maxPer !== null && periodAmount !== null && maxPer > periodAmount) warnings.push(`The per-payment limit (${t(maxPer)}) is above the per-period limit (${t(periodAmount)}).`);
  let rep = Math.round(m.min_reputation);
  if (rep < 0 || rep > 100) {
    warnings.push("Reputation is a 0–100 score; I clamped it.");
    rep = Math.max(0, Math.min(100, rep));
  }
  if (m.payees === "erc8004-verified" && rep < 50) warnings.push(`A minimum reputation of ${rep} lets low-rated agents be paid.`);
  if (m.payees === "listed") warnings.push("A fixed payee list needs the payees' addresses; add them before signing.");

  if (parent) {
    const chain = /^0x[0-9a-fA-F]{64}$/.test(parent) ? d.registry.chainOf(parent as `0x${string}`) : undefined;
    if (!chain) warnings.push("I don't know that parent delegation, so I couldn't check the grant against its budget.");
    else {
      try {
        const b = await getBudget(d.ctx, chain);
        if (!b.spendable) warnings.push(`The parent can't spend right now: ${b.blockedBy}.`);
        else if (b.remaining !== undefined && cap > b.remaining) warnings.push(`The cap (${t(cap)}) is above what the parent has left (${t(b.remaining)}); payments would stop at the parent's limit.`);
        const pt = linkTerms(d.ctx, chain[0]!);
        const end = Math.floor(Date.now() / 1000) + expires;
        const parentEnd = b.links.map((l) => l.expiresAt).filter((x): x is bigint => x !== undefined).reduce<bigint | undefined>((a, x) => (a === undefined || x < a ? x : a), undefined);
        if (parentEnd !== undefined && BigInt(end) > parentEnd) warnings.push(`It would outlive its parent (which ends ${new Date(Number(parentEnd) * 1000).toISOString()}); it stops working when the parent does.`);
        if (pt.period && periodAmount !== null && Number(pt.period.periodSeconds) === periodSeconds && periodAmount > pt.period.amount)
          warnings.push(`The per-period limit is looser than the parent's (${t(pt.period.amount)} per ${dur(Number(pt.period.periodSeconds))}).`);
      } catch {
        warnings.push("I couldn't read the parent's budget from the chain right now.");
      }
    }
  }

  const plain = [`${m.delegate_label || "The agent"} may spend at most ${t(cap)} in total.`];
  if (periodAmount !== null) plain.push(`At most ${t(periodAmount)} every ${dur(periodSeconds)}.`);
  if (maxPer !== null) plain.push(`No single payment above ${t(maxPer)}.`);
  plain.push(`Expires ${dur(expires)} after signing.`);
  plain.push(m.payees === "erc8004-verified" ? `Only ERC-8004-verified agents with reputation ≥ ${rep} can be paid.` : "Only payees on an approved list can be paid.");
  plain.push("A guardian can freeze it instantly. Nothing is signed until you approve it.");
  return {
    policy: {
      delegateLabel: (m.delegate_label || "Agent").slice(0, 80),
      cap: cap.toString(),
      period: periodAmount !== null ? { amount: periodAmount.toString(), seconds: periodSeconds } : null,
      expiresInSeconds: expires,
      maxPerPayment: maxPer?.toString() ?? null,
      payees: m.payees,
      minReputation: rep,
    },
    plain,
    warnings,
  };
}

export async function previewPolicy(d: PolicyDeps, text: string, parent?: string): Promise<PolicyPreview> {
  if (!d.llm) throw new HttpError(503, "The policy assistant isn't configured on this gateway (DEEPSEEK_API_KEY).");
  const m = await askModel(d.llm, text, d.model).catch((e: unknown) => {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, `The policy assistant isn't available right now: ${e instanceof Error ? e.message : String(e)}`);
  });
  return finish(d, m, parent);
}
