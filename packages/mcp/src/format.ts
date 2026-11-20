/** Plain-language formatting and parsing for tool inputs and outputs. */
import { formatUnits } from "viem";

export const tusd = (v: bigint) => `${formatUnits(v, 6)} tUSD8`;
export const iso = (s: bigint) => new Date(Number(s) * 1000).toISOString().replace(".000Z", "Z");
export const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-4)}`;
export const minBig = (...xs: (bigint | undefined)[]) =>
  xs.filter((x): x is bigint => x !== undefined).reduce<bigint | undefined>((a, b) => (a === undefined || b < a ? b : a), undefined);

const UNIT: Record<string, bigint> = { s: 1n, m: 60n, h: 3_600n, d: 86_400n };

/** "30m", "+2h", "1d", unix seconds, or an ISO-8601 time → unix seconds. Undefined if unreadable. */
export function parseExpiry(input: string, now: bigint): bigint | undefined {
  const s = input.trim();
  const rel = /^\+?(\d{1,7})\s*(s|m|h|d)$/i.exec(s);
  if (rel) return now + BigInt(rel[1]!) * UNIT[rel[2]!.toLowerCase()]!;
  if (/^\d{9,11}$/.test(s)) return BigInt(s);
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? BigInt(Math.floor(t / 1000)) : undefined;
}

/** JSON-safe copy: bigints as decimal strings. */
export const plain = <T>(v: T): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/** An error as one plain sentence: never a stack, never a wall of RPC detail. */
export function friendly(e: unknown, what = "That"): string {
  const err = e as { name?: string; shortMessage?: string; message?: string; cause?: { code?: string; message?: string } };
  const msg = err?.shortMessage ?? err?.message ?? String(e);
  const code = err?.cause?.code ?? "";
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|ECONNRESET|UND_ERR/i.test(`${code} ${msg} ${err?.cause?.message ?? ""}`))
    return `${what} failed: the service couldn't be reached (${code || "network error"}).`;
  if (err?.name === "HttpRequestError" || /HTTP request failed/i.test(msg)) return `${what} failed: the chain RPC couldn't be reached.`;
  if (err?.name === "TimeoutError" || /timed? ?out/i.test(msg)) return `${what} failed: the request timed out.`;
  const first = msg.split("\n")[0]!.trim();
  return first.length > 300 ? `${first.slice(0, 297)}…` : first;
}
