/**
 * `soak report`: the evidence for the submission, docs/evidence/soak-<chain>.md and .json, from the soak's store
 * (local run) or from a running soak's /stats (e.g. the Railway edge, `<backend>/soak/stats`).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatEther, formatUnits } from "viem";
import type { SoakStats } from "./stats";

const n = (v: number | null | undefined, unit = "") => (v === null || v === undefined ? "n/a" : `${v.toLocaleString("en-US")}${unit}`);
const s = (ms: number | null) => (ms === null ? "n/a" : `${(ms / 1000).toFixed(1)} s`);
const short = (h: string) => (h.length > 14 ? `${h.slice(0, 10)}…` : h);

export function renderMarkdown(st: SoakStats): string {
  const chain = st.chainId === 44005 ? "Aevum (chain 44005)" : `the local Aevum fork (chain ${st.chainId})`;
  const c = st.counts;
  const lines: string[] = [];
  lines.push(`# Phase 5 soak on ${chain}`, "");
  lines.push(
    `Generated ${st.generatedAt} by \`services/soak\` (\`pnpm --filter @quartermaster/soak report\`); raw data in \`soak-${st.chainId}.json\`.`,
    "",
    `Scripted agents (no LLM) paid \`${st.resource}\` over x402 (exact / erc7710) from a dedicated treasury grant, each payment a single-use leaf under ${st.mode === "flat" ? "treasury → agent (2 links)" : "treasury → soak lead → agent (3 links)"}, signed inside the isolated signer and settled on chain by the facilitator relayer.`,
    "",
  );
  lines.push("| Metric | Value |", "|---|---|");
  lines.push(`| Run state | ${st.state}${st.stateReason ? `: ${st.stateReason}` : ""} |`);
  lines.push(`| Window | ${st.window.firstAt ?? "n/a"} → ${st.window.lastAt ?? "n/a"} (${st.window.hours} h) |`);
  lines.push(`| **Settled payments** | **${n(c.settled)}** (${n(c.settledViaReconcile)} confirmed by reconciliation) |`);
  lines.push(`| Refused / failed / abandoned / unresolved | ${n(c.refused)} / ${n(c.failed)} / ${n(c.abandoned)} / ${n(c.unresolved)} |`);
  lines.push(`| Success rate | ${st.successRate === null ? "n/a" : `${st.successRate} %`} of ${n(c.attempts)} attempts |`);
  lines.push(`| Rate | ${n(st.ratePerHour)} settled per hour |`);
  lines.push(`| Latency (request → settled, client side) | p50 ${s(st.latencyMs.p50)}, p95 ${s(st.latencyMs.p95)}, max ${s(st.latencyMs.max)} (n = ${st.latencyMs.n}) |`);
  lines.push(`| Gas (from receipts) | ${n(Number(st.gas.total))} total over ${n(st.gas.receipts)} receipts, ${n(st.gas.perPayment)} per payment, ${st.gas.avgGasPriceGwei ?? "n/a"} gwei average |`);
  lines.push(`| tQDAY spent on gas (relayer) | ${st.gas.tqdaySpent} |`);
  lines.push(`| tUSD8 paid to the vendor | ${st.tusd8.spent} (${st.tusd8.avgPriceAtomic === null ? "n/a" : formatUnits(BigInt(st.tusd8.avgPriceAtomic), 6)} per payment) |`);
  lines.push(
    `| Relayer balance | ${st.relayer.firstWei ? formatEther(BigInt(st.relayer.firstWei)) : "n/a"} → ${st.relayer.latest ?? "n/a"} tQDAY (min ${st.relayer.minWei ? formatEther(BigInt(st.relayer.minWei)) : "n/a"}, ${st.relayer.samples} samples; shared with the judge sandbox) |`,
  );
  const fin = Object.entries(st.finality)
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  lines.push(`| Finality of settled payments | ${fin || "n/a"} |`);
  lines.push(`| Reverted settlement txs | ${n(st.gas.reverted)} |`);
  lines.push("");

  lines.push("## Agents", "", `| Agent | Address | ${st.mode === "flat" ? "Root (treasury → agent)" : "Link (lead → agent)"} | Settled | Refused | Failed | tUSD8 |`, "|---|---|---|---|---|---|---|");
  if (st.lead) lines.push(`| ${st.lead.name} (lead, root delegate) | \`${st.lead.address}\` | root \`${short(st.run)}\` from treasury \`${st.treasury}\` | | | | |`);
  for (const a of st.agents) lines.push(`| ${a.name} | \`${a.address}\` | \`${short(a.link)}\` | ${a.settled} | ${a.refused} | ${a.failed} | ${formatUnits(BigInt(a.spentAtomic), 6)} |`);
  lines.push("");

  lines.push("## Sample transactions", "");
  if (!st.samples.length) lines.push("None yet.");
  else {
    lines.push("| # | Time (UTC) | Agent | Tx | Gas | Latency | Finality |", "|---|---|---|---|---|---|---|");
    for (const x of st.samples) {
      const tx = x.url ? `[${short(x.tx)}](${x.url})` : `\`${short(x.tx)}\` (fork, no explorer)`;
      lines.push(`| ${x.id} | ${x.at} | ${x.agent} | ${tx} | ${x.gasUsed ?? "n/a"} | ${s(x.latencyMs)} | ${x.finality ?? "sequenced"} |`);
    }
  }
  lines.push("");
  if (st.reasons.length) {
    lines.push("## Why payments didn't settle", "", "| Outcome | Reason | Count |", "|---|---|---|");
    for (const r of st.reasons) lines.push(`| ${r.outcome} | ${r.reason.replace(/\|/g, "\\|").replace(/\n/g, " ")} | ${r.count} |`);
    lines.push("");
  }
  lines.push(
    "## How to read this",
    "",
    "- *Settled* means the facilitator's redemption tx was mined (sequenced) and the vendor delivered the content; *finality* is the facilitator's later check of the CDK virtual / ZK-verified stages.",
    "- *Refused* means a policy said no before any money moved (buyer, signer or facilitator simulation). *Failed* and *abandoned* moved no money; *abandoned* is a signed leaf the facilitator never saw.",
    "- A payment whose outcome was unknown (timeout, restart) is never re-sent: it is reconciled against the facilitator's ledger (`/settlements/erc7710:<leafHash>`).",
    "- Gas and tQDAY come from the settlement receipts; the relayer balance is sampled from the facilitator's `/health` and also pays for the judge sandbox.",
    "",
  );
  return lines.join("\n");
}

export function writeReport(st: SoakStats, outDir: string): { md: string; json: string } {
  mkdirSync(outDir, { recursive: true });
  const md = join(outDir, `soak-${st.chainId}.md`);
  const js = join(outDir, `soak-${st.chainId}.json`);
  writeFileSync(md, renderMarkdown(st));
  writeFileSync(js, JSON.stringify(st, null, 2) + "\n");
  return { md, json: js };
}
