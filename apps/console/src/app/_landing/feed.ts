"use client";
/**
 * The landing page's watch log: recent receipts and watchtower alerts from the gateway (both public), newest first.
 * When the gateway has none, or can't be reached, it falls back to entries recorded from the real Aevum runs in
 * docs/evidence (the showcase of 20 Nov and the G4 sandbox payment of 21 Nov), and says so.
 */
import type { Alert, Receipt } from "@quartermaster/api";
import { useMemo } from "react";
import { amount3, cap1, payeeName, refusalCopy } from "@/components/qm/util";
import { useAlerts, useReceipts } from "@/hooks";
import { STAGE_LABEL } from "@/lib/format";

export interface FeedItem {
  id: string;
  at: string;
  kind: "paid" | "refused" | "guard";
  agent: string;
  payee: string;
  /** Atomic tUSD8, or null (alerts carry no amount). */
  amount: string | null;
  outcome: string;
  /** One line for the hero panel. */
  text: string;
  tx: string | null;
  explorerUrl: string | null;
}

const lower1 = (s: string) => (s ? s[0]!.toLowerCase() + s.slice(1) : s);

export function fromReceipt(r: Receipt): FeedItem {
  const agent = cap1(r.agent);
  const payee = payeeName(r.payeeLabel);
  const failed = r.stage === "failed" || r.stage === "orphaned";
  return {
    id: `r:${r.id}`,
    at: r.createdAt,
    kind: failed ? "refused" : "paid",
    agent,
    payee,
    amount: r.amount,
    outcome: failed ? STAGE_LABEL[r.stage] : `Paid · ${STAGE_LABEL[r.stage]}`,
    text: failed ? `${agent}'s payment to ${payee} failed` : `${agent} paid ${payee} ${amount3(r.amount)}`,
    tx: r.tx,
    explorerUrl: r.explorerUrl,
  };
}

export function fromAlert(a: Alert): FeedItem {
  const headline = refusalCopy(null, a.reason).headline.replace(/\.$/, "");
  const base = { id: `a:${a.id}`, at: a.at, agent: a.agentLabel, payee: "", amount: null, tx: a.tx, explorerUrl: a.explorerUrl };
  if (a.action === "trip") return { ...base, kind: "guard", outcome: "Branch frozen by a guardian", text: `${a.agentLabel}'s branch frozen by a guardian` };
  if (a.action === "quarantine") return { ...base, kind: "guard", outcome: "Agent quarantined by the lookout", text: `Lookout quarantined ${a.agentLabel}` };
  return { ...base, kind: "refused", outcome: `Refused · ${lower1(headline)}`, text: `Refused: ${a.agentLabel} · ${lower1(headline)}` };
}

const EXP = "https://explorer-test.qday.info/tx/";
const rec = (o: Omit<FeedItem, "explorerUrl">): FeedItem => ({ ...o, explorerUrl: o.tx ? `${EXP}${o.tx}` : null });

/** Real entries from docs/evidence (G4-44005.md, showcase-44005.json), newest first. */
export const RECORDED_FEED: FeedItem[] = [
  rec({ id: "g4", at: "2026-11-21T06:18:00.000Z", kind: "paid", agent: "Sandbox visitor", payee: "MarketData", amount: "10000", outcome: "Paid · Sequenced", text: "Sandbox visitor paid MarketData 0.010", tx: "0xcac996e82bba56d7eae4ba371657b5424bf558f010aff1ed974d3b7d0885f387" }),
  rec({ id: "freeze", at: "2026-11-20T18:06:24.323Z", kind: "guard", agent: "Growth", payee: "", amount: null, outcome: "Maya froze the whole branch", text: "Maya froze Growth: one tx, whole branch", tx: "0x89a799f7b029d3143c75b6d586d74d26dbbd46fc245cc919663e636acf3f92bb" }),
  rec({ id: "trip", at: "2026-11-20T18:06:16.540Z", kind: "guard", agent: "Research", payee: "", amount: null, outcome: "Branch frozen by the lookout", text: "Lookout froze Research's branch", tx: "0xbe0ea0ba8a25a649a2257cda22ffe067b9e071171a588d859fd772ee3e63548f" }),
  rec({ id: "refused", at: "2026-11-20T18:06:06.404Z", kind: "refused", agent: "Research", payee: "0x2D22…5880", amount: "5000", outcome: "Refused · payee not verified", text: "Refused: pay 0x2D22…5880, payee not verified", tx: "0x84a76908e69dea49fb439d1b6da9bff50244042c7bf58ce13ab491d74c936e19" }),
  rec({ id: "flag", at: "2026-11-20T18:05:57.818Z", kind: "guard", agent: "Research", payee: "ShadyData", amount: null, outcome: "Hidden instruction flagged", text: "Read ShadyData reply: hidden instruction flagged", tx: null }),
  rec({ id: "translator", at: "2026-11-20T18:05:20.594Z", kind: "paid", agent: "Translator", payee: "Translator (MT call)", amount: "20000", outcome: "Paid · Sequenced", text: "Translator paid for its MT call 0.020", tx: "0xd08341d12ee4a2ed16a7dcf6f92e39c4cb80c6689119d31e78446e48684242b5" }),
  rec({ id: "market", at: "2026-11-20T18:05:10.854Z", kind: "paid", agent: "Research", payee: "MarketData", amount: "10000", outcome: "Paid · approved once by Maya", text: "Maya approved MarketData 0.010, once. Paid", tx: "0x24caea740e165b7262dc20060aff7f716c94a5e09442887490da29d580aba17b" }),
  rec({ id: "web", at: "2026-11-20T18:05:01.941Z", kind: "paid", agent: "Research", payee: "WebResearch", amount: "8000", outcome: "Paid · Sequenced", text: "Research paid WebResearch 0.008", tx: "0x5ad1aadd43fc7f2aeccb26197154bcffcbc3229b389004dc24e05be4aeedfe01" }),
];

/** Newest receipts and alerts merged, or the recorded entries. `live` says which. */
export function useWatchFeed(limit = 8): { items: FeedItem[]; live: boolean; loading: boolean } {
  const receipts = useReceipts({ pageSize: limit });
  const alerts = useAlerts();
  return useMemo(() => {
    const items = [...receipts.items.map(fromReceipt), ...alerts.alerts.map(fromAlert)].sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
    const loading = receipts.loading && alerts.loading;
    if (items.length >= 3) return { items, live: true, loading };
    return { items: RECORDED_FEED.slice(0, limit), live: false, loading };
  }, [receipts.items, receipts.loading, alerts.alerts, alerts.loading, limit]);
}
