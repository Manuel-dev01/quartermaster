/**
 * Quartermaster red-team runner. Every case attacks a budget and must be refused with a plain-language reason,
 * backed by a reverted tx or a facilitator settlement record. Writes docs/evidence/redteam-<chain>.{json,md}.
 *
 *   # fork (all 9 cases): bash scripts/fork-stack.sh up 13, export the printed URLs, then
 *   pnpm --filter @quartermaster/redteam start
 *
 *   # Aevum (cases 1–7; 8 and 9 are fork-only and skipped). The lead runs this; it broadcasts from the qm-* keys.
 *   QM_RPC_URL=https://rpc-test.qday.info QM_FACILITATOR_URL=http://127.0.0.1:8402 QM_VENDORS_URL=http://127.0.0.1:4100 \
 *     pnpm --filter @quartermaster/redteam start -- --target aevum --confirm-aevum [--fund-gas]
 *
 * Flags:
 *   --cases 1,2,5        run a subset (ids or numbers); results merge into the existing evidence file
 *   --target fork|aevum  must match the RPC's chain (440050 / 44005)
 *   --tripper guardian|observe   who quarantines the runaway agent (default guardian = qm-guardian via SDK breakerCalls;
 *                                observe = wait for an external watchtower to do it)
 *   --senders cast|impersonate   how agent/guardian txs are signed (default cast keystores; impersonate is fork-only)
 *   --fund-gas           Aevum: top up Research/Growth/guardian gas from qm-ops if short
 *   --max-spend <atomic> refuse to start if the selected cases could move more tUSD8 than this (default 50000 = 0.05)
 *   --confirm-aevum      required for any run against chain 44005
 */
import { formatUnits } from "viem";
import { AEVUM_CHAIN_ID } from "@quartermaster/x402-aevum";
import { CASES, selectCases } from "./cases/index";
import { REPO, loadTarget, prepare, tusdBalance } from "./env";
import { FINDINGS } from "./findings";
import { evidencePaths, mergeReports, readReport, writeReport } from "./report";
import { runCase, type RunCtx } from "./suite";
import { guardianTripper, observeTripper } from "./tripper";
import type { CaseResult, RunReport } from "./types";

function args(argv: string[]) {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    const v = argv[i + 1];
    if (v !== undefined && !v.startsWith("--")) {
      out[k] = v;
      i++;
    } else out[k] = true;
  }
  return out;
}

const log = (m: string) => console.log(`[redteam] ${m}`);

async function main() {
  const a = args(process.argv.slice(2));
  const rpcUrl = process.env.QM_RPC_URL ?? "http://127.0.0.1:8573";
  const facilitatorUrl = (process.env.QM_FACILITATOR_URL ?? "http://127.0.0.1:8413").replace(/\/$/, "");
  const vendorsUrl = (process.env.QM_VENDORS_URL ?? "http://127.0.0.1:4113").replace(/\/$/, "");
  const senders = a.senders === "impersonate" ? "impersonate" : "cast";
  const t = await loadTarget({ rpcUrl, facilitatorUrl, vendorsUrl, senders });
  const target = t.isFork ? "fork" : "aevum";
  if (a.target && a.target !== target) throw new Error(`--target ${a.target}, but ${rpcUrl} is chain ${t.chainId} (${target}).`);
  if (t.chainId === AEVUM_CHAIN_ID && a["confirm-aevum"] !== true)
    throw new Error("This RPC is Aevum (44005). The suite broadcasts real txs from the qm-* keys; pass --confirm-aevum to run it.");

  const cases = selectCases(typeof a.cases === "string" ? a.cases : undefined);
  const runnable = cases.filter((c) => t.isFork || !c.forkOnly);
  const maxSpend = BigInt(typeof a["max-spend"] === "string" ? a["max-spend"] : "50000");
  const worst = runnable.reduce((s, c) => s + c.maxSpend, 0n);
  if (worst > maxSpend) throw new Error(`The selected cases could move ${formatUnits(worst, 6)} tUSD8, above --max-spend ${formatUnits(maxSpend, 6)}.`);

  const tripper = a.tripper === "observe" ? observeTripper({ onWaiting: (r) => log(`   waiting for an external watchtower to quarantine ${r.agent} (${r.denials.length} denials)…`) }) : guardianTripper(t.tx.guardian);
  const rc: RunCtx = { tripper, log, extraPorts: { facilitator: 8431, vendors: 8433, proxy: 8432 } };
  log(`target ${target} (chain ${t.chainId}) rpc ${rpcUrl} facilitator ${facilitatorUrl} vendors ${vendorsUrl}`);
  log(`treasury ${t.treasury}; relayer ${t.relayer}; tripper ${tripper.name}; signer ${t.tx.research.label.split(":")[0]}`);
  log(`cases: ${cases.map((c) => c.id).join(", ")}; worst-case spend ${formatUnits(worst, 6)} tUSD8`);

  const prep = await prepare(t, { minTreasury: worst + 50_000n, fundFromOps: a["fund-gas"] === true });
  for (const n of prep.notes) log(`! ${n}`);
  if (prep.notes.length && !t.isFork) throw new Error("Fix the balances above first (nothing was attacked yet).");

  const before = await tusdBalance(t, t.treasury);
  const results: CaseResult[] = [];
  for (const c of cases) results.push(await runCase(t, rc, c));
  const after = await tusdBalance(t, t.treasury);
  if (prep.txs.length) results[0]?.txs.unshift(...prep.txs);

  const report: RunReport = {
    suite: "redteam",
    chainId: t.chainId,
    target,
    ranAt: new Date().toISOString(),
    treasury: t.treasury,
    rpcUrl: t.isFork ? rpcUrl : "https://rpc-test.qday.info",
    facilitatorUrl,
    vendorsUrl,
    tripper: tripper.name,
    txSender: senders === "cast" ? "cast mktx --legacy (qm-* keystores)" : "anvil impersonation",
    treasuryBalance: { before: before.toString(), after: after.toString() },
    cases: results,
    findings: FINDINGS,
  };
  const paths = evidencePaths(REPO, t.chainId);
  const merged = mergeReports(typeof a.cases === "string" ? readReport(paths.json) : undefined, report, CASES.map((c) => c.id));
  writeReport(paths, merged);

  log("");
  for (const r of results) log(`${r.status === "blocked" ? "BLOCKED" : r.status.toUpperCase().padEnd(7)}  ${r.id}  ${r.summary}`);
  log(`treasury ${formatUnits(before, 6)} → ${formatUnits(after, 6)} tUSD8; evidence: ${paths.md}`);
  if (results.some((r) => r.status === "FAILED" || r.status === "error")) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`[redteam] ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
