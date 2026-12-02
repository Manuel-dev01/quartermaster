/** Small display helpers shared by the qm components. Money and stage text come from src/lib/format.ts. */
import type { TreeNode, Vendor } from "@quartermaster/api";
import { formatAtomic } from "@/lib/format";

export const cap1 = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** Accepts unix seconds, ms-since-epoch (> 1e12), an ISO string or a Date. */
export function toMs(at: number | string | Date | null | undefined): number | null {
  if (at === null || at === undefined || at === "") return null;
  if (typeof at === "number") return at > 1e12 ? at : at * 1000;
  const ms = new Date(at).getTime();
  return Number.isFinite(ms) ? ms : null;
}

const pad = (n: number) => String(n).padStart(2, "0");
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** "10:16" in the viewer's time zone (24 h). */
export function clock(at: number | string | Date | null | undefined, seconds = false): string {
  const ms = toMs(at);
  if (ms === null) return "";
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ""}`;
}

/** "20 Nov 18:05" in the viewer's time zone. */
export function dayClock(at: number | string | Date | null | undefined): string {
  const ms = toMs(at);
  if (ms === null) return "";
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${clock(ms)}`;
}

/** Display amount with the designs' three-decimal minimum: "10000" → "0.010", "472000" → "0.472". */
export const amount3 = (v: string | bigint | null | undefined): string => formatAtomic(v, { minDecimals: 3 });

/** "per 24 h", "per week" for a TreeNode period. */
export function perText(period: TreeNode["period"]): string {
  if (!period) return "";
  const s = period.seconds;
  if (s === 86_400) return "per 24 h";
  if (s === 604_800) return "per week";
  if (s === 3_600) return "per hour";
  if (s % 86_400 === 0) return `per ${s / 86_400} days`;
  if (s % 3_600 === 0) return `per ${s / 3_600} h`;
  return `per ${s} s`;
}

/**
 * A vendor's 0–100 reputation: the VerifiedPayeeRegistry's cached score (`Vendor.reputation`, additive), else a score
 * parsed from Vendor.verifiedReason ("… reputation 92 from …") for older gateways, else null.
 */
export function reputationOf(v: Pick<Vendor, "verifiedReason" | "reputation"> | Pick<Vendor, "verifiedReason"> | null | undefined): number | null {
  const rep = v && "reputation" in v ? v.reputation : undefined;
  if (rep) return rep.score;
  const m = v?.verifiedReason?.match(/reputation\s+(\d{1,3})/i);
  return m ? Number(m[1]) : null;
}

/** "MarketData (ERC-8004 #1)" / "MarketData (agent 1)" → "MarketData". Payee labels carry the ERC-8004 id in brackets. */
export const payeeName = (label: string): string => label.replace(/\s*\((agent \d+|ERC-8004 #\d+|external)\)\s*$/i, "");

export interface RefusalCopy {
  /** One short sentence for the big heading, e.g. "This payee isn't verified." */
  headline: string;
  /** The rule that held, in plain words. */
  rule: string;
}

/**
 * Plain-language heading + rule for a refusal, from the enforcer / x402 code (e.g.
 * "VerifiedPayeeEnforcer:payee-not-verified") or, failing that, the refusal text itself.
 */
export function refusalCopy(code: string | null | undefined, reason?: string | null): RefusalCopy {
  const hay = `${code ?? ""} ${reason ?? ""}`;
  const has = (re: RegExp) => re.test(hay);
  if (has(/VerifiedPayee|not on the verified|payee isn't|unverified/i)) return { headline: "This payee isn't verified.", rule: "Only verified vendors can be paid." };
  if (has(/ERC20PeriodTransfer|per[- ]period/i)) return { headline: "Over the budget's limit for this period.", rule: "A budget can't spend more than its allowance per period." };
  if (has(/ERC20TransferAmount|allowance-exceeded|exceed a spending cap|over the cap/i)) return { headline: "Over the budget's cap.", rule: "A budget can never spend more than its cap, and neither can anything under it." };
  if (has(/already been used|replay|nonce|already used/i)) return { headline: "This payment was already used.", rule: "Each signed payment works exactly once." };
  if (has(/CircuitBreaker|frozen|tripped|quarantin/i)) return { headline: "This budget is frozen.", rule: "Nothing under a frozen branch or a quarantined agent can pay." };
  if (has(/Timestamp|expired/i)) return { headline: "This budget has expired.", rule: "A budget stops working at its expiry time." };
  if (has(/LimitedCalls|single-use|one payment only/i)) return { headline: "This one-time permission is used up.", rule: "A one-time approval pays once." };
  if (has(/Redeemer/i)) return { headline: "The wrong agent tried to use this budget.", rule: "Only the agent a budget was granted to can spend it." };
  if (has(/PurposeTag/i)) return { headline: "The payment's purpose didn't match.", rule: "A budget tagged for a purpose pays only for that purpose." };
  if (has(/AllowedTargets|AllowedMethods/i)) return { headline: "That kind of transaction isn't allowed.", rule: "Budgets allow tUSD8 transfers only." };
  return { headline: "The payment was refused.", rule: "The budget's on-chain rules didn't allow it." };
}
