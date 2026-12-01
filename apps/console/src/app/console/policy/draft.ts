/**
 * Policy assistant helpers: the editable form behind a PolicyPreview, its plain-English lines (worded like the
 * gateway's services/gateway/src/policy.ts, so an edited draft reads the same as an unedited one), and the hand-off
 * to the setup wizard, where the human's own wallet signs. Nothing here signs anything.
 */
import { PolicyPreview } from "@quartermaster/api";
import { formatAtomic, parseTusd } from "@/lib/format";

export type Policy = PolicyPreview["policy"];
export type PeriodKey = "none" | "hour" | "day" | "week" | "month" | "custom";

export const PERIOD_SECONDS: Record<Exclude<PeriodKey, "none" | "custom">, number> = { hour: 3_600, day: 86_400, week: 604_800, month: 2_592_000 };
export const PERIOD_LABEL: Record<PeriodKey, string> = { none: "Never (one budget)", hour: "Every hour", day: "Every day", week: "Every week", month: "Every 30 days", custom: "Custom period" };

export interface DraftForm {
  to: string;
  cap: string;
  periodAmount: string;
  period: PeriodKey;
  /** Only for period = custom (from the assistant). */
  customSeconds: number;
  hours: string;
  maxPer: string;
  payees: Policy["payees"];
  minRep: string;
}

const human = (atomic: string | null | undefined) => (atomic ? formatAtomic(atomic, { minDecimals: 0 }).replace(/,/g, "") : "");

export function formFromPolicy(p: Policy): DraftForm {
  const s = p.period?.seconds ?? 0;
  const key = (Object.entries(PERIOD_SECONDS).find(([, v]) => v === s)?.[0] as PeriodKey | undefined) ?? (p.period ? "custom" : "none");
  const h = p.expiresInSeconds / 3600;
  return {
    to: p.delegateLabel,
    cap: human(p.cap),
    periodAmount: human(p.period?.amount),
    period: key,
    customSeconds: s,
    hours: Number.isInteger(h) ? String(h) : h.toFixed(2),
    maxPer: human(p.maxPerPayment),
    payees: p.payees,
    minRep: String(p.minReputation),
  };
}

export type FieldErrors = Partial<Record<keyof DraftForm, string>>;

function amountOrError(v: string, what: string, errors: FieldErrors, key: keyof DraftForm, optional: boolean): bigint | null {
  if (!v.trim()) {
    if (!optional) errors[key] = `Enter ${what}.`;
    return null;
  }
  try {
    return parseTusd(v);
  } catch {
    errors[key] = `"${v}" isn't an amount in tUSD8 (up to 6 decimal places).`;
    return null;
  }
}

/** Form → policy, with a plain-language error per bad field. */
export function policyFromForm(f: DraftForm): { policy: Policy | null; errors: FieldErrors } {
  const errors: FieldErrors = {};
  if (!f.to.trim()) errors.to = "Name who gets the budget.";
  else if (f.to.trim().length > 80) errors.to = "Keep the name under 80 characters.";
  const cap = amountOrError(f.cap, "the total budget", errors, "cap", false);
  if (cap !== null && cap <= 0n) errors.cap = "Enter an amount above zero.";
  let period: Policy["period"] = null;
  if (f.period !== "none") {
    const amt = amountOrError(f.periodAmount, "how much per period", errors, "periodAmount", false);
    if (amt !== null && amt <= 0n) errors.periodAmount = "Enter an amount above zero, or set Resets to Never.";
    const seconds = f.period === "custom" ? f.customSeconds : PERIOD_SECONDS[f.period];
    if (amt !== null && amt > 0n && seconds > 0) period = { amount: amt.toString(), seconds };
  }
  const hours = Number(f.hours);
  if (!f.hours.trim() || !Number.isFinite(hours) || hours <= 0) errors.hours = "Enter how many hours it lasts.";
  else if (hours * 3600 < 60) errors.hours = "At least one minute (0.02 hours).";
  else if (hours > 365 * 24) errors.hours = "At most a year (8,760 hours).";
  const maxPer = amountOrError(f.maxPer, "a per-payment limit", errors, "maxPer", true);
  if (maxPer !== null && maxPer <= 0n) errors.maxPer = "Leave it empty for no limit, or enter an amount above zero.";
  const rep = Number(f.minRep);
  if (!/^\d{1,3}$/.test(f.minRep.trim()) || rep > 100) errors.minRep = "A whole number from 0 to 100.";
  if (Object.keys(errors).length || cap === null) return { policy: null, errors };
  return {
    policy: {
      delegateLabel: f.to.trim(),
      cap: cap.toString(),
      period,
      expiresInSeconds: Math.round(hours * 3600),
      maxPerPayment: maxPer && maxPer > 0n ? maxPer.toString() : null,
      payees: f.payees,
      minReputation: rep,
    },
    errors,
  };
}

const t = (atomic: string | bigint) => `${formatAtomic(atomic, { minDecimals: 0 })} tUSD8`;
const dur = (s: number) => (s % 86_400 === 0 ? `${s / 86_400} day(s)` : s % 3_600 === 0 ? `${s / 3_600} hour(s)` : `${s} s`);

/** The same lines the gateway writes for a preview, for a policy the human has edited. */
export function plainLines(p: Policy): string[] {
  const out = [`${p.delegateLabel || "The agent"} may spend at most ${t(p.cap)} in total.`];
  if (p.period) out.push(`At most ${t(p.period.amount)} every ${dur(p.period.seconds)}.`);
  if (p.maxPerPayment) out.push(`No single payment above ${t(p.maxPerPayment)}.`);
  out.push(`Expires ${dur(p.expiresInSeconds)} after signing.`);
  out.push(p.payees === "erc8004-verified" ? `Only ERC-8004-verified agents with reputation ≥ ${p.minReputation} can be paid.` : "Only payees on an approved list can be paid.");
  out.push("A guardian can freeze it instantly. Nothing is signed until you approve it.");
  return out;
}

/** "Freeze anything that pays an unverified vendor" is a kill-switch job, not a budget. */
export function isGuardianAction(text: string): boolean {
  const s = text.toLowerCase();
  return /\b(freeze|stop|block|quarantine|revoke|kill|pause)\b/.test(s) && !/\b(give|let|grant|allow|budget of|may spend|can spend)\b/.test(s);
}

/** Hand-off to /console/setup: the reviewed policy becomes the new treasury's first budget there. */
export const POLICY_HANDOFF_KEY = "qm:policy-draft:v1";

export interface PolicyHandoff {
  policy: Policy;
  text: string;
  at: number;
}

export function saveHandoff(h: PolicyHandoff): void {
  try {
    sessionStorage.setItem(POLICY_HANDOFF_KEY, JSON.stringify(h));
  } catch {
    /* storage blocked: setup still works without a first budget */
  }
}

export function loadHandoff(): PolicyHandoff | null {
  try {
    const raw = sessionStorage.getItem(POLICY_HANDOFF_KEY);
    if (!raw) return null;
    const h = JSON.parse(raw) as Partial<PolicyHandoff>;
    const policy = PolicyPreview.shape.policy.safeParse(h?.policy);
    return policy.success ? { policy: policy.data, text: typeof h.text === "string" ? h.text : "", at: typeof h.at === "number" ? h.at : 0 } : null;
  } catch {
    return null;
  }
}

export function clearHandoff(): void {
  try {
    sessionStorage.removeItem(POLICY_HANDOFF_KEY);
  } catch {
    /* ignore */
  }
}
