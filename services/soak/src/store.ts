/**
 * The soak's own record (node:sqlite): every attempt with its outcome, the agents' links, and relayer balance samples.
 * A run is keyed by the root grant's hash, so a new bootstrap starts a new run and the old one stays readable.
 *
 * Payment states:
 *   started   → the attempt began; nothing is signed yet
 *   signed    → the agent's single-use leaf is signed (its hash is the settlement id: erc7710:<leafHash>)
 *   pending   → the facilitator answered "pending" for this header
 *   unknown   → the outcome is unknown (timeout, crash, seller error after signing): reconcile with the facilitator
 *   settled | refused | failed | abandoned     (final)
 * Nothing in here is secret: addresses, hashes, amounts and reasons.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type PaymentState = "started" | "signed" | "pending" | "unknown" | "settled" | "refused" | "failed" | "abandoned";
export const UNRESOLVED: PaymentState[] = ["started", "signed", "pending", "unknown"];

export interface PaymentRow {
  id: number;
  run: string;
  agent: string;
  url: string;
  state: PaymentState;
  /** Provisional outcome for an unresolved payment the facilitator never saw (used when the grace period ends). */
  prelim: "refused" | "failed" | null;
  amount: bigint;
  leafHash: string | null;
  settlementId: string | null;
  tx: string | null;
  blockNumber: number | null;
  gasUsed: bigint | null;
  gasPrice: bigint | null;
  receiptStatus: string | null;
  finality: string | null;
  stage: string | null;
  reason: string | null;
  code: string | null;
  latencyMs: number | null;
  reconciled: boolean;
  startedAt: number;
  endedAt: number | null;
}

export interface LinkRow {
  agent: string;
  address: string;
  hash: string;
  delegation: string;
  createdAt: number;
}

export interface Finish {
  state: PaymentState;
  prelim?: "refused" | "failed" | null;
  amount?: bigint;
  settlementId?: string | null;
  tx?: string | null;
  blockNumber?: number | null;
  stage?: string | null;
  reason?: string | null;
  code?: string | null;
  latencyMs?: number | null;
  reconciled?: boolean;
  endedAt?: number | null;
}

type Row = Record<string, string | number | null>;
const big = (v: unknown) => (v === null || v === undefined ? null : BigInt(String(v)));

function toPayment(r: Row): PaymentRow {
  return {
    id: Number(r.id),
    run: String(r.run),
    agent: String(r.agent),
    url: String(r.url),
    state: r.state as PaymentState,
    prelim: (r.prelim as PaymentRow["prelim"]) ?? null,
    amount: BigInt(String(r.amount ?? "0")),
    leafHash: (r.leaf_hash as string) ?? null,
    settlementId: (r.settlement_id as string) ?? null,
    tx: (r.tx as string) ?? null,
    blockNumber: r.block_number === null ? null : Number(r.block_number),
    gasUsed: big(r.gas_used),
    gasPrice: big(r.gas_price),
    receiptStatus: (r.receipt_status as string) ?? null,
    finality: (r.finality as string) ?? null,
    stage: (r.stage as string) ?? null,
    reason: (r.reason as string) ?? null,
    code: (r.code as string) ?? null,
    latencyMs: r.latency_ms === null ? null : Number(r.latency_ms),
    reconciled: Number(r.reconciled) === 1,
    startedAt: Number(r.started_at),
    endedAt: r.ended_at === null ? null : Number(r.ended_at),
  };
}

export class SoakStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run TEXT NOT NULL,
        agent TEXT NOT NULL,
        url TEXT NOT NULL,
        state TEXT NOT NULL,
        prelim TEXT,
        amount TEXT NOT NULL,
        leaf_hash TEXT,
        settlement_id TEXT,
        tx TEXT,
        block_number INTEGER,
        gas_used TEXT,
        gas_price TEXT,
        receipt_status TEXT,
        finality TEXT,
        stage TEXT,
        reason TEXT,
        code TEXT,
        latency_ms INTEGER,
        reconciled INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS payments_run_state ON payments(run, state);
      CREATE UNIQUE INDEX IF NOT EXISTS payments_leaf ON payments(leaf_hash) WHERE leaf_hash IS NOT NULL;
      CREATE TABLE IF NOT EXISTS links (
        run TEXT NOT NULL,
        agent TEXT NOT NULL,
        address TEXT NOT NULL,
        hash TEXT NOT NULL,
        delegation TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run, agent)
      );
      CREATE TABLE IF NOT EXISTS relayer (
        at INTEGER NOT NULL,
        address TEXT NOT NULL,
        wei TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
  }

  close() {
    this.db.close();
  }

  // ---------------------------------------------------------------- meta
  getMeta(k: string): string | undefined {
    const r = this.db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined;
    return r?.v;
  }
  setMeta(k: string, v: string) {
    this.db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
  }

  // ---------------------------------------------------------------- links
  getLink(run: string, agent: string): LinkRow | undefined {
    const r = this.db.prepare("SELECT * FROM links WHERE run = ? AND agent = ?").get(run, agent) as Row | undefined;
    return r ? { agent: String(r.agent), address: String(r.address), hash: String(r.hash), delegation: String(r.delegation), createdAt: Number(r.created_at) } : undefined;
  }
  putLink(run: string, l: LinkRow) {
    this.db
      .prepare("INSERT INTO links (run, agent, address, hash, delegation, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(run, agent) DO UPDATE SET address = excluded.address, hash = excluded.hash, delegation = excluded.delegation, created_at = excluded.created_at")
      .run(run, l.agent, l.address, l.hash, l.delegation, l.createdAt);
  }
  links(run: string): LinkRow[] {
    return (this.db.prepare("SELECT * FROM links WHERE run = ? ORDER BY agent").all(run) as Row[]).map((r) => ({
      agent: String(r.agent),
      address: String(r.address),
      hash: String(r.hash),
      delegation: String(r.delegation),
      createdAt: Number(r.created_at),
    }));
  }

  // ---------------------------------------------------------------- payments
  begin(run: string, agent: string, url: string, amount: bigint, at: number): number {
    const r = this.db
      .prepare("INSERT INTO payments (run, agent, url, state, amount, started_at, updated_at) VALUES (?, ?, ?, 'started', ?, ?, ?)")
      .run(run, agent, url, amount.toString(), at, at);
    return Number(r.lastInsertRowid);
  }

  setUrl(id: number, url: string) {
    this.db.prepare("UPDATE payments SET url = ? WHERE id = ?").run(url, id);
  }

  /** Recorded synchronously, before the signature goes back to the SDK (and before any header is sent). */
  setLeaf(id: number, leafHash: string, at: number) {
    this.db.prepare("UPDATE payments SET leaf_hash = ?, settlement_id = ?, state = 'signed', updated_at = ? WHERE id = ?").run(leafHash, `erc7710:${leafHash}`, at, id);
  }

  finish(id: number, f: Finish, at: number) {
    const sets: string[] = ["state = ?", "updated_at = ?"];
    const vals: (string | number | null)[] = [f.state, at];
    const put = (col: string, v: string | number | null | undefined) => {
      if (v === undefined) return;
      sets.push(`${col} = ?`);
      vals.push(v);
    };
    put("prelim", f.prelim);
    put("amount", f.amount === undefined ? undefined : f.amount.toString());
    put("settlement_id", f.settlementId);
    put("tx", f.tx);
    put("block_number", f.blockNumber);
    put("stage", f.stage);
    put("reason", f.reason === undefined || f.reason === null ? f.reason : f.reason.slice(0, 500));
    put("code", f.code);
    put("latency_ms", f.latencyMs);
    put("reconciled", f.reconciled === undefined ? undefined : f.reconciled ? 1 : 0);
    put("ended_at", f.endedAt);
    vals.push(id);
    this.db.prepare(`UPDATE payments SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  }

  get(id: number): PaymentRow | undefined {
    const r = this.db.prepare("SELECT * FROM payments WHERE id = ?").get(id) as Row | undefined;
    return r ? toPayment(r) : undefined;
  }

  rows(run: string): PaymentRow[] {
    return (this.db.prepare("SELECT * FROM payments WHERE run = ? ORDER BY id").all(run) as Row[]).map(toPayment);
  }

  unresolved(run: string): PaymentRow[] {
    return (this.db.prepare(`SELECT * FROM payments WHERE run = ? AND state IN (${UNRESOLVED.map(() => "?").join(",")}) ORDER BY id`).all(run, ...UNRESOLVED) as Row[]).map(toPayment);
  }

  /**
   * After a restart nothing is in flight in this process: an attempt that never signed is failed (nothing could have
   * been charged), and one that signed is handed to reconciliation.
   */
  recoverAfterRestart(run: string, at: number): { failed: number; toReconcile: number } {
    const failed = this.db
      .prepare("UPDATE payments SET state = 'failed', stage = 'restart', reason = 'The soak restarted before this payment was signed; nothing was charged.', ended_at = ?, updated_at = ? WHERE run = ? AND state = 'started'")
      .run(at, at, run).changes;
    const toReconcile = this.db
      .prepare("UPDATE payments SET state = 'unknown', prelim = COALESCE(prelim, 'failed'), updated_at = ? WHERE run = ? AND state = 'signed'")
      .run(at, run).changes;
    return { failed: Number(failed), toReconcile: Number(toReconcile) };
  }

  needingReceipts(run: string, limit: number): PaymentRow[] {
    return (this.db.prepare("SELECT * FROM payments WHERE run = ? AND state = 'settled' AND tx IS NOT NULL AND gas_used IS NULL ORDER BY id LIMIT ?").all(run, limit) as Row[]).map(toPayment);
  }

  setReceipt(id: number, r: { gasUsed: bigint; gasPrice: bigint; blockNumber: number; status: string }, at: number) {
    this.db
      .prepare("UPDATE payments SET gas_used = ?, gas_price = ?, block_number = ?, receipt_status = ?, updated_at = ? WHERE id = ?")
      .run(r.gasUsed.toString(), r.gasPrice.toString(), r.blockNumber, r.status, at, id);
  }

  needingFinality(run: string, endedBefore: number, limit: number): PaymentRow[] {
    return (
      this.db
        .prepare("SELECT * FROM payments WHERE run = ? AND state = 'settled' AND settlement_id IS NOT NULL AND (finality IS NULL OR finality != 'verified') AND ended_at <= ? ORDER BY updated_at LIMIT ?")
        .all(run, endedBefore, limit) as Row[]
    ).map(toPayment);
  }

  setFinality(id: number, finality: string, at: number) {
    this.db.prepare("UPDATE payments SET finality = ?, updated_at = ? WHERE id = ?").run(finality, at, id);
  }

  // ---------------------------------------------------------------- relayer
  addRelayerSample(at: number, address: string, wei: bigint) {
    this.db.prepare("INSERT INTO relayer (at, address, wei) VALUES (?, ?, ?)").run(at, address, wei.toString());
  }

  relayerSamples(since = 0): { at: number; address: string; wei: bigint }[] {
    return (this.db.prepare("SELECT * FROM relayer WHERE at >= ? ORDER BY at").all(since) as Row[]).map((r) => ({ at: Number(r.at), address: String(r.address), wei: BigInt(String(r.wei)) }));
  }
}
