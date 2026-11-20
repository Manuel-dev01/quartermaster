/** Caveats in plain English, for consoles, MCP tool output and approval prompts. */
import { formatUnits } from "viem";
import type { Delegation } from "@quartermaster/x402-aevum/browser";
import { linkTerms } from "./budget";
import type { QmContext } from "./context";

const tusd = (v: bigint) => `${formatUnits(v, 6)} tUSD8`;
const when = (s: bigint) => new Date(Number(s) * 1000).toISOString().replace(".000Z", "Z");
const dur = (s: bigint) => (s % 86_400n === 0n ? `${s / 86_400n} day(s)` : s % 3_600n === 0n ? `${s / 3_600n} hour(s)` : `${s} s`);

export function describeDelegation(ctx: QmContext, d: Pick<Delegation, "caveats" | "delegate" | "delegator">): string[] {
  const t = linkTerms(ctx, d);
  const lines = [`${d.delegator} lets ${d.delegate} spend from this budget.`];
  if (t.cap !== undefined) lines.push(`At most ${tusd(t.cap)} in total.`);
  if (t.period) lines.push(`At most ${tusd(t.period.amount)} every ${dur(t.period.periodSeconds)}.`);
  if (t.expiresAt !== undefined) lines.push(`Expires ${when(t.expiresAt)}.`);
  if (t.verifiedPayee === "erc8004") lines.push("Only ERC-8004-verified agents can be paid.");
  if (t.verifiedPayee === "merkle") lines.push("Only payees on an approved list can be paid.");
  if (t.realm) lines.push(`A guardian of treasury ${t.realm} can freeze it instantly.`);
  return lines;
}
