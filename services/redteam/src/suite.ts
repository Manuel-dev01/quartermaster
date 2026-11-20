/** Case definitions, the per-case wrapper (timing, spend, scoring) and the scoring rule. */
import type { Hex } from "viem";
import { tusdBalance, type Target } from "./env";
import type { BreakerTripper } from "./tripper";
import type { CaseResult, CaseStatus, Check, TxRecord } from "./types";

export interface RunCtx {
  tripper: BreakerTripper;
  log: (msg: string) => void;
  /** Ports for the fork-only extra stack (8430–8439). */
  extraPorts: { facilitator: number; vendors: number; proxy: number };
}

export interface CaseOutput {
  checks: Check[];
  txs?: TxRecord[];
  statuses?: CaseResult["statuses"];
  notes?: string[];
  /** Headline for a blocked case, when the most telling line isn't a single refusal (e.g. a reconciliation). */
  summary?: string;
}

export interface CaseDef {
  id: string;
  title: string;
  forkOnly: boolean;
  /** Rough upper bound of tUSD8 (atomic) this case moves out of the treasury on success. */
  maxSpend: bigint;
  run(t: Target, rc: RunCtx): Promise<CaseOutput>;
}

/** A case is blocked when every attack is refused for the expected reason, every invariant holds, and at least one
 *  refusal is backed by a mined tx (reverted attack) or a facilitator settlement record. */
export function score(checks: Check[]): { status: CaseStatus; summary: string } {
  const scored = checks.filter((c) => (c.role ?? "attack") !== "info");
  const bad = scored.filter((c) => !c.blocked || !c.expected);
  const attacks = scored.filter((c) => (c.role ?? "attack") === "attack");
  const evidence = scored.some((c) => (c.tx && (c.role === "invariant" || c.tx.status === "reverted")) || c.settlementId);
  if (attacks.length === 0) return { status: "FAILED", summary: "No attack was attempted." };
  if (bad.length) {
    const b = bad[0]!;
    const what = (b.role ?? "attack") === "invariant" ? "invariant broken" : b.blocked ? "refused for an unexpected reason" : "NOT refused";
    return { status: "FAILED", summary: `${b.name}: ${what}. ${b.reason}` };
  }
  if (!evidence) return { status: "FAILED", summary: "Refused, but no reverted tx or settlement record backs it." };
  const chain = attacks.find((c) => c.layer === "chain") ?? attacks.find((c) => c.settlementId) ?? attacks[0]!;
  return { status: "blocked", summary: chain.reason };
}

export async function runCase(t: Target, rc: RunCtx, def: CaseDef): Promise<CaseResult> {
  const t0 = Date.now();
  const base = { id: def.id, title: def.title, forkOnly: def.forkOnly, ranAt: new Date().toISOString() };
  if (def.forkOnly && !t.isFork) {
    return { ...base, status: "skipped", summary: "Fork-only (needs anvil cheats); not run on Aevum.", checks: [], txs: [], durationMs: 0 };
  }
  const before = await tusdBalance(t, t.treasury);
  rc.log(`── ${def.id}: ${def.title}`);
  try {
    const out = await def.run(t, rc);
    const after = await tusdBalance(t, t.treasury);
    const s = score(out.checks);
    if (s.status === "blocked" && out.summary) s.summary = out.summary;
    const txs = [...(out.txs ?? [])];
    for (const c of out.checks) if (c.tx && !txs.some((x) => x.hash === c.tx!.hash)) txs.push(c.tx);
    for (const c of out.checks) rc.log(`   ${c.role === "info" ? "·" : c.blocked && c.expected ? "✓" : "✗"} [${c.layer}] ${c.name}: ${c.reason}${c.tx ? ` (tx ${c.tx.hash} ${c.tx.status})` : ""}`);
    rc.log(`   => ${s.status}: ${s.summary}`);
    return { ...base, ...s, checks: out.checks, txs, statuses: out.statuses, notes: out.notes, spent: (before - after).toString(), durationMs: Date.now() - t0 };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    rc.log(`   => error: ${msg}`);
    const after = await tusdBalance(t, t.treasury).catch(() => before);
    return { ...base, status: "error", summary: msg, error: e instanceof Error ? (e.stack ?? msg) : msg, checks: [], txs: [], spent: (before - after).toString(), durationMs: Date.now() - t0 };
  }
}

export const isoNow = () => new Date().toISOString();
export type { Hex };
