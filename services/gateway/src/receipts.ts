/**
 * The receipts ledger (`GET /api/receipts`, `/api/receipts/export.csv`): EIP-712-signed receipts with the CDK finality
 * stage from the receipts service, newest first; if the receipts service is down, plain payment rows from the indexer
 * (stage "sequenced", no signature) so the ledger never goes blank.
 */
import { getAddress } from "viem";
import type { Receipt, ReceiptsPage } from "@quartermaster/api";
import type { Labels } from "./labels";
import { UpstreamError, fetchJson, txUrl } from "./util";

interface ReceiptView {
  id: string;
  seq: number;
  status: string;
  statusText: string;
  txHash: string;
  blockNumber: number;
  blockTimestamp: number;
  payer: string;
  agent: string | null;
  payee: string;
  amount: string;
  purpose: string | null;
  authorityChain: string[];
  explorerUrl: string;
  signature: string;
}

interface PaymentView {
  id: number;
  txHash: string;
  blockNumber: number;
  blockTimestamp: number;
  realm: string;
  agent: string | null;
  payee: string;
  amount: string;
  purpose: string | null;
  authorityChain: string[];
  explorerUrl: string;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const STAGES = new Set(["signed", "submitted", "sequenced", "virtual", "verified", "failed", "orphaned"]);
const SEQUENCED_TEXT = "Included in an Aevum block by the sequencer. Final in practice, not yet proven (usually ~30 min to virtual).";

export interface ReceiptsDeps {
  receiptsUrl?: string;
  indexerUrl?: string;
  labels: Labels;
  /** tx URL prefix; null on chains without an explorer (the local fork). */
  explorerTx: string | null;
  cacheMs?: number;
  now?: () => number;
  /** Additive: plain-words purposes for a page of receipts (PurposeBook.describe), same order; null = unknown. */
  purposes?: (rs: Receipt[]) => (string | null)[];
}

interface Row {
  seq: number;
  receipt: Receipt;
}

export class ReceiptsService {
  private cache?: { at: number; rows: Row[]; source: "receipts" | "indexer" };
  constructor(private readonly d: ReceiptsDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  private agentLabel(a: string | null) {
    return a ? this.d.labels.of(a) : "direct (EIP-3009)";
  }

  fromReceipt(r: ReceiptView): Row {
    return {
      seq: r.seq,
      receipt: {
        id: r.id,
        tx: HEX32.test(r.txHash) ? r.txHash : null,
        explorerUrl: this.d.explorerTx ? (r.explorerUrl ?? null) : null,
        block: String(r.blockNumber),
        stage: (STAGES.has(r.status) ? r.status : "sequenced") as Receipt["stage"],
        stageText: r.statusText,
        payer: getAddress(r.payer),
        payee: getAddress(r.payee),
        payeeLabel: this.d.labels.of(r.payee),
        amount: r.amount,
        purpose: r.purpose && HEX32.test(r.purpose) ? r.purpose : null,
        authorityChain: r.authorityChain.filter((h) => HEX32.test(h)),
        agent: this.agentLabel(r.agent),
        createdAt: new Date(r.blockTimestamp * 1000).toISOString(),
        signature: r.signature && /^0x[0-9a-fA-F]*$/.test(r.signature) ? r.signature : null,
      },
    };
  }

  fromPayment(p: PaymentView): Row {
    return {
      seq: p.id,
      receipt: {
        id: `indexer:${p.id}`,
        tx: HEX32.test(p.txHash) ? p.txHash : null,
        explorerUrl: this.d.explorerTx ? (p.explorerUrl ?? txUrl(this.d.explorerTx, p.txHash)) : null,
        block: String(p.blockNumber),
        stage: "sequenced",
        stageText: SEQUENCED_TEXT,
        payer: getAddress(p.realm),
        payee: getAddress(p.payee),
        payeeLabel: this.d.labels.of(p.payee),
        amount: p.amount,
        purpose: p.purpose && HEX32.test(p.purpose) ? p.purpose : null,
        authorityChain: p.authorityChain.filter((h) => HEX32.test(h)),
        agent: this.agentLabel(p.agent),
        createdAt: new Date(p.blockTimestamp * 1000).toISOString(),
        signature: null,
      },
    };
  }

  private async load(): Promise<{ rows: Row[]; source: "receipts" | "indexer" }> {
    if (this.cache && this.now() - this.cache.at < (this.d.cacheMs ?? 3_000)) return this.cache;
    let out: { rows: Row[]; source: "receipts" | "indexer" } | undefined;
    if (this.d.receiptsUrl) {
      try {
        const rows: Row[] = [];
        for (let after = 0, i = 0; i < 20; i++) {
          const page = await fetchJson<{ items: ReceiptView[]; nextAfterSeq: number }>("receipts service", `${this.d.receiptsUrl}/receipts?afterSeq=${after}&limit=1000`, { timeoutMs: 6_000 });
          rows.push(...page.items.map((r) => this.fromReceipt(r)));
          if (page.items.length < 1000) break;
          after = page.nextAfterSeq;
        }
        out = { rows, source: "receipts" };
      } catch {
        out = undefined;
      }
    }
    if (!out) {
      if (!this.d.indexerUrl) throw new UpstreamError("receipts service", "Neither the receipts service nor the indexer is configured or reachable.");
      const rows: Row[] = [];
      for (let after = 0, i = 0; i < 20; i++) {
        const page = await fetchJson<{ items: PaymentView[]; nextAfterId: number }>("indexer", `${this.d.indexerUrl}/payments?afterId=${after}&limit=1000`, { timeoutMs: 6_000 });
        rows.push(...page.items.map((p) => this.fromPayment(p)));
        if (page.items.length < 1000) break;
        after = page.nextAfterId;
      }
      out = { rows, source: "indexer" };
    }
    out.rows.sort((a, b) => b.seq - a.seq);
    this.cache = { at: this.now(), ...out };
    return out;
  }

  /**
   * Newest first; `cursor` is the seq to continue below. Optional filters: `delegation` keeps receipts whose authority
   * chain contains that delegation hash (a budget's payments), `tx` keeps receipts with one of those tx hashes.
   */
  async page(limit = 50, cursor?: string, filter: { delegation?: string; tx?: string[] } = {}): Promise<ReceiptsPage> {
    const { rows: all } = await this.load();
    const del = filter.delegation?.toLowerCase();
    const txs = filter.tx?.length ? new Set(filter.tx.map((t) => t.toLowerCase())) : null;
    const rows = all.filter(
      (r) => (!del || r.receipt.authorityChain.some((h) => h.toLowerCase() === del)) && (!txs || (r.receipt.tx !== null && txs.has(r.receipt.tx.toLowerCase()))),
    );
    const lim = Math.max(1, Math.min(500, limit));
    const below = cursor && /^\d+$/.test(cursor) ? Number(cursor) : Infinity;
    const items = rows.filter((r) => r.seq < below).slice(0, lim);
    const more = rows.some((r) => r.seq < (items.at(-1)?.seq ?? -1));
    return { items: this.withPurposes(items.map((r) => r.receipt)), cursor: items.length === lim && more ? String(items.at(-1)!.seq) : null };
  }

  private withPurposes(rs: Receipt[]): Receipt[] {
    if (!this.d.purposes || !rs.length) return rs;
    let words: (string | null)[];
    try {
      words = this.d.purposes(rs);
    } catch {
      return rs;
    }
    return rs.map((r, i) => ({ ...r, purposeText: words[i] ?? null }));
  }

  /** Every receipt, newest first (stats). */
  async all(): Promise<Receipt[]> {
    return (await this.load()).rows.map((r) => r.receipt);
  }

  /** One receipt by id, or undefined. */
  async get(id: string): Promise<Receipt | undefined> {
    const row = (await this.load()).rows.find((r) => r.receipt.id === id);
    return row ? this.withPurposes([row.receipt])[0] : undefined;
  }

  /** The receipts service's signed CSV, or our own from the indexer rows. */
  async csv(): Promise<string> {
    if (this.d.receiptsUrl) {
      try {
        const r = await fetch(`${this.d.receiptsUrl}/export.csv`, { signal: AbortSignal.timeout(10_000) });
        if (r.ok) return await r.text();
      } catch {
        /* fall back below */
      }
    }
    const { rows } = await this.load();
    const header = ["receipt_id", "status", "block_time_utc", "tx_hash", "block", "payer", "agent", "payee", "payee_label", "amount", "purpose", "authority_chain", "explorer_url", "signature"];
    const lines = rows.map(({ receipt: x }) => [x.id, x.stage, x.createdAt, x.tx ?? "", x.block ?? "", x.payer, x.agent, x.payee, x.payeeLabel, x.amount, x.purpose ?? "", x.authorityChain.join(" "), x.explorerUrl ?? "", x.signature ?? ""]);
    return toCsv(header, lines);
  }
}

/** RFC 4180 CSV; a cell starting with = + - @ (or a tab/CR) is prefixed with ' so spreadsheets don't run it. */
export function toCsv(header: string[], rows: (string | number | null)[][]): string {
  const cell = (v: string | number | null) => {
    let s = v === null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
