/**
 * Plain-language formatting. Amounts on the wire are atomic tUSD8 (6 decimals) as decimal strings; every helper
 * here accepts those strings (or bigints) and never uses floating point for money.
 */
import type { FinalityStage, TreeNode } from "@quartermaster/api";

export const TUSD8_DECIMALS = 6;

/** "12345" → "0.012345"; trims trailing zeros but keeps at least `minDecimals`. */
export function formatAtomic(v: string | bigint | null | undefined, o: { decimals?: number; minDecimals?: number } = {}): string {
  if (v === null || v === undefined || v === "") return "";
  const decimals = o.decimals ?? TUSD8_DECIMALS;
  const n = typeof v === "bigint" ? v : BigInt(v);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  const min = o.minDecimals ?? 2;
  if (frac.length < min) frac = frac.padEnd(min, "0");
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

/** "50000" → "0.05 tUSD8". Null → "no cap". */
export function formatTusd(v: string | bigint | null | undefined, o: { nullText?: string } = {}): string {
  if (v === null || v === undefined || v === "") return o.nullText ?? "no cap";
  return `${formatAtomic(v)} tUSD8`;
}

/** Human "0.05" → atomic 50000n. Throws a plain-language error on bad input. */
export function parseTusd(human: string): bigint {
  const s = human.trim().replace(/^\$/, "").replace(/\s*tusd8$/i, "");
  if (!/^\d+(\.\d{0,6})?$/.test(s)) throw new Error(`"${human}" isn't an amount in tUSD8 (up to 6 decimal places).`);
  const [w, f = ""] = s.split(".");
  return BigInt(w!) * 10n ** 6n + BigInt(f.padEnd(6, "0") || "0");
}

/** Fraction spent (0..1) for a meter; null when the node has no cap. */
export function spentRatio(n: Pick<TreeNode, "cap" | "spent">): number | null {
  if (!n.cap || n.cap === "0" || n.spent === null) return null;
  const r = Number((BigInt(n.spent) * 10_000n) / BigInt(n.cap)) / 10_000;
  return Math.max(0, Math.min(1, r));
}

/** 0x1234…abcd */
export function shortAddress(a: string | null | undefined, head = 6, tail = 4): string {
  if (!a) return "";
  return a.length <= head + tail + 2 ? a : `${a.slice(0, head)}…${a.slice(-tail)}`;
}
/** 0x5ad1aadd… */
export const shortHash = (h: string | null | undefined): string => (h ? (h.length > 10 ? `${h.slice(0, 10)}…` : h) : "");

/** Explorer link for a tx: `explorer` is the tx URL prefix from Org (e.g. https://explorer-test.qday.info/tx/). */
export function explorerTx(explorer: string | null | undefined, tx: string | null | undefined): string | null {
  if (!tx || !explorer) return null;
  return explorer.endsWith("/") ? `${explorer}${tx}` : explorer.includes("/tx") ? `${explorer}/${tx}` : `${explorer}/tx/${tx}`;
}
export function explorerAddress(explorer: string | null | undefined, address: string): string | null {
  if (!explorer) return null;
  return explorer.replace(/\/tx\/?$/, "") + `/address/${address}`;
}

/** Finality stages in the order they happen. `failed` and `orphaned` are terminal side exits. */
export const STAGE_ORDER: FinalityStage[] = ["signed", "submitted", "sequenced", "virtual", "verified"];

export const STAGE_LABEL: Record<FinalityStage, string> = {
  signed: "Signed",
  submitted: "Submitted",
  sequenced: "Sequenced",
  virtual: "Batched to L1",
  verified: "ZK-verified",
  failed: "Failed",
  orphaned: "Dropped",
};

export const STAGE_TEXT: Record<FinalityStage, string> = {
  signed: "Signed in your browser. Nothing has been sent yet.",
  submitted: "Sent to the facilitator, which broadcasts the transaction and pays its gas.",
  sequenced: "In a block on Aevum (about 1 s). The payment is final for everyday use.",
  virtual: "The block's batch has been posted to Ethereum L1.",
  verified: "A zero-knowledge proof of the batch has been verified on L1. This is final.",
  failed: "The payment didn't go through. No money moved.",
  orphaned: "The block was dropped by a reorganisation; the payment is being re-checked.",
};

/** Index of a stage on the ladder (−1 for failed/orphaned). */
export function stageIndex(s: FinalityStage): number {
  return STAGE_ORDER.indexOf(s);
}
export function stageReached(current: FinalityStage, target: FinalityStage): boolean {
  const c = stageIndex(current);
  return c >= 0 && c >= stageIndex(target);
}

/** "in 29 min", "3 h ago", "expired 2 days ago". `at` is unix seconds, a Date, or an ISO string. */
export function relativeTime(at: number | string | Date | null | undefined, now: number = Date.now()): string {
  if (at === null || at === undefined) return "";
  const ms = typeof at === "number" ? at * 1000 : new Date(at).getTime();
  if (!Number.isFinite(ms)) return "";
  const d = ms - now;
  const abs = Math.abs(d);
  const unit =
    abs < 45_000 ? (["s", 1_000] as const)
    : abs < 45 * 60_000 ? (["min", 60_000] as const)
    : abs < 22 * 3_600_000 ? (["h", 3_600_000] as const)
    : (["day", 86_400_000] as const);
  const n = Math.max(1, Math.round(abs / unit[1]));
  const label = unit[0] === "day" && n !== 1 ? "days" : unit[0];
  if (abs < 5_000) return "just now";
  return d >= 0 ? `in ${n} ${label}` : `${n} ${label} ago`;
}

/** Expiry in plain words: "expires in 29 min" / "expired 3 min ago" / "no expiry". */
export function expiryText(expiresAt: number | null | undefined, now: number = Date.now()): string {
  if (!expiresAt) return "no expiry";
  return expiresAt * 1000 > now ? `expires ${relativeTime(expiresAt, now)}` : `expired ${relativeTime(expiresAt, now)}`;
}

/** mm:ss countdown for a unix-seconds deadline. */
export function countdown(expiresAt: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.floor(expiresAt - now / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** "1.2 s", "850 ms", "1 min 4 s". */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  return `${m} min ${Math.round((ms % 60_000) / 1_000)} s`;
}

/** "86400" → "day", period caption for a TreeNode. */
export function periodText(p: { amount: string; seconds: number } | null | undefined): string {
  if (!p) return "";
  const s = p.seconds;
  const per = s === 86_400 ? "day" : s === 604_800 ? "week" : s === 3_600 ? "hour" : s % 86_400 === 0 ? `${s / 86_400} days` : s % 3_600 === 0 ? `${s / 3_600} hours` : `${s} s`;
  return `${formatTusd(p.amount)} per ${per}`;
}

export const NODE_STATUS_TEXT: Record<TreeNode["status"], string> = {
  active: "Active",
  revoked: "Revoked",
  expired: "Expired",
  frozen: "Frozen by the guardian",
  quarantined: "Agent quarantined",
  spent: "Fully spent",
};

/** Status → a neutral tone a design system can map to colours. */
export type Tone = "good" | "info" | "warn" | "bad" | "muted";
export const NODE_STATUS_TONE: Record<TreeNode["status"], Tone> = {
  active: "good",
  revoked: "bad",
  expired: "muted",
  frozen: "bad",
  quarantined: "warn",
  spent: "muted",
};
export const STAGE_TONE: Record<FinalityStage, Tone> = {
  signed: "info",
  submitted: "info",
  sequenced: "good",
  virtual: "good",
  verified: "good",
  failed: "bad",
  orphaned: "warn",
};

/** Turn any thrown value into one plain sentence for the UI. */
export function plainError(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === "AbortError") return "The request was cancelled.";
    if (e instanceof TypeError && /fetch|network|load failed/i.test(e.message)) return "Couldn't reach the server. Check your connection and try again.";
    return e.message;
  }
  return typeof e === "string" ? e : "Something went wrong.";
}
