/**
 * Idempotency ledger (SQLite via node:sqlite).
 *
 * Keys: `eip3009:<payer>:<nonce>` (the EIP-3009 nonce *is* the idempotency key) and
 * `erc7710:<leafDelegationHash>`. One row per payment; every state change is also appended to an
 * event log so `GET /settlements/:id` can show the whole story.
 *
 *   received → verified → submitted → sequenced → settled
 *        ↘          ↘          ↘           ↘
 *                        failed  (→ received again only after on-chain reconciliation)
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Address, Hex } from "viem";
import type { AssetTransferMethod } from "./constants";

export type LedgerState = "received" | "verified" | "submitted" | "sequenced" | "settled" | "failed";
export type Finality = "sequenced" | "virtual" | "verified";

export const TRANSITIONS: Record<LedgerState, readonly LedgerState[]> = {
  received: ["verified", "failed"],
  verified: ["submitted", "failed"],
  // submitted → submitted: re-broadcast or re-signed after a nonce re-sync; → settled: someone else's tx consumed it
  submitted: ["submitted", "sequenced", "settled", "failed"],
  sequenced: ["settled", "failed"],
  failed: ["received", "settled"],
  settled: [],
};

export function canTransition(from: LedgerState, to: LedgerState): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface SettlementRecord {
  id: string;
  method: AssetTransferMethod;
  payer: Address;
  payTo: Address;
  asset: Address;
  amount: string;
  network: string;
  state: LedgerState;
  txHash: Hex | null;
  rawTx: Hex | null;
  relayerNonce: number | null;
  blockNumber: string | null;
  finality: Finality | null;
  /** "self" = our tx; "other" = a third party's tx consumed the authorization first (funds still reached payTo). */
  settledBy: "self" | "other" | null;
  errorReason: string | null;
  errorMessage: string | null;
  attempts: number;
  payload: string;
  requirements: string;
  /** EIP-3009 validBefore (unix s), used by reconciliation. */
  validBefore: number | null;
  /** Block height when the row was created: lower bound for log searches during reconciliation. */
  startBlock: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface LedgerEvent {
  settlementId: string;
  state: LedgerState;
  detail: string | null;
  at: number;
}

export type NewSettlement = Pick<
  SettlementRecord,
  "id" | "method" | "payer" | "payTo" | "asset" | "amount" | "network" | "payload" | "requirements" | "validBefore" | "startBlock"
>;

export type SettlementPatch = Partial<
  Pick<
    SettlementRecord,
    "txHash" | "rawTx" | "relayerNonce" | "blockNumber" | "finality" | "settledBy" | "errorReason" | "errorMessage" | "attempts"
  >
>;

export class IllegalTransitionError extends Error {
  override name = "IllegalTransitionError";
}

const COLS: Record<keyof SettlementPatch, string> = {
  txHash: "tx_hash",
  rawTx: "raw_tx",
  relayerNonce: "relayer_nonce",
  blockNumber: "block_number",
  finality: "finality",
  settledBy: "settled_by",
  errorReason: "error_reason",
  errorMessage: "error_message",
  attempts: "attempts",
};

type Row = Record<string, string | number | null>;

function fromRow(r: Row): SettlementRecord {
  return {
    id: r.id as string,
    method: r.method as AssetTransferMethod,
    payer: r.payer as Address,
    payTo: r.pay_to as Address,
    asset: r.asset as Address,
    amount: r.amount as string,
    network: r.network as string,
    state: r.state as LedgerState,
    txHash: (r.tx_hash as Hex | null) ?? null,
    rawTx: (r.raw_tx as Hex | null) ?? null,
    relayerNonce: r.relayer_nonce === null ? null : Number(r.relayer_nonce),
    blockNumber: (r.block_number as string | null) ?? null,
    finality: (r.finality as Finality | null) ?? null,
    settledBy: (r.settled_by as "self" | "other" | null) ?? null,
    errorReason: (r.error_reason as string | null) ?? null,
    errorMessage: (r.error_message as string | null) ?? null,
    attempts: Number(r.attempts),
    payload: r.payload as string,
    requirements: r.requirements as string,
    validBefore: r.valid_before === null ? null : Number(r.valid_before),
    startBlock: (r.start_block as string | null) ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export class Ledger {
  readonly db: DatabaseSync;

  constructor(path = ":memory:", private readonly now: () => number = Date.now) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS settlements (
        id TEXT PRIMARY KEY,
        method TEXT NOT NULL,
        payer TEXT NOT NULL,
        pay_to TEXT NOT NULL,
        asset TEXT NOT NULL,
        amount TEXT NOT NULL,
        network TEXT NOT NULL,
        state TEXT NOT NULL,
        tx_hash TEXT,
        raw_tx TEXT,
        relayer_nonce INTEGER,
        block_number TEXT,
        finality TEXT,
        settled_by TEXT,
        error_reason TEXT,
        error_message TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL,
        requirements TEXT NOT NULL,
        valid_before INTEGER,
        start_block TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS settlements_state ON settlements(state);
      CREATE INDEX IF NOT EXISTS settlements_tx ON settlements(tx_hash);
      CREATE TABLE IF NOT EXISTS settlement_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        settlement_id TEXT NOT NULL,
        state TEXT NOT NULL,
        detail TEXT,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS settlement_events_id ON settlement_events(settlement_id);
    `);
  }

  close() {
    this.db.close();
  }

  get(id: string): SettlementRecord | undefined {
    const r = this.db.prepare("SELECT * FROM settlements WHERE id = ?").get(id) as Row | undefined;
    return r ? fromRow(r) : undefined;
  }

  /** Insert a `received` row, or return the existing one untouched. Never overwrites. */
  begin(rec: NewSettlement): { record: SettlementRecord; created: boolean } {
    const t = this.now();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO settlements (id, method, payer, pay_to, asset, amount, network, state, payload, requirements, valid_before, start_block, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'received', ?, ?, ?, ?, ?, ?)`,
      )
      .run(rec.id, rec.method, rec.payer, rec.payTo, rec.asset, rec.amount, rec.network, rec.payload, rec.requirements, rec.validBefore, rec.startBlock, t, t);
    const created = Number(res.changes) === 1;
    if (created) this.event(rec.id, "received", null, t);
    return { record: this.get(rec.id)!, created };
  }

  /** Move a row to `to` (checked against TRANSITIONS) and apply `patch`, atomically. */
  transition(id: string, to: LedgerState, patch: SettlementPatch = {}, detail?: string): SettlementRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const cur = this.get(id);
      if (!cur) throw new IllegalTransitionError(`No settlement ${id}.`);
      if (!canTransition(cur.state, to)) throw new IllegalTransitionError(`Settlement ${id} can't go from ${cur.state} to ${to}.`);
      this.write(id, to, patch);
      this.event(id, to, detail ?? null);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return this.get(id)!;
  }

  /** Patch fields without a state change (e.g. finality upgrades). */
  update(id: string, patch: SettlementPatch): SettlementRecord {
    const cur = this.get(id);
    if (!cur) throw new IllegalTransitionError(`No settlement ${id}.`);
    this.write(id, cur.state, patch);
    return this.get(id)!;
  }

  private write(id: string, state: LedgerState, patch: SettlementPatch) {
    const sets = ["state = ?", "updated_at = ?"];
    const vals: (string | number | null)[] = [state, this.now()];
    for (const [k, v] of Object.entries(patch) as [keyof SettlementPatch, unknown][]) {
      if (v === undefined) continue;
      sets.push(`${COLS[k]} = ?`);
      vals.push(v as string | number | null);
    }
    vals.push(id);
    this.db.prepare(`UPDATE settlements SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
  }

  private event(id: string, state: LedgerState, detail: string | null, at = this.now()) {
    this.db.prepare("INSERT INTO settlement_events (settlement_id, state, detail, at) VALUES (?, ?, ?, ?)").run(id, state, detail, at);
  }

  events(id: string): LedgerEvent[] {
    return (this.db.prepare("SELECT * FROM settlement_events WHERE settlement_id = ? ORDER BY seq").all(id) as Row[]).map((r) => ({
      settlementId: r.settlement_id as string,
      state: r.state as LedgerState,
      detail: (r.detail as string | null) ?? null,
      at: Number(r.at),
    }));
  }

  listByState(states: LedgerState[], limit = 100): SettlementRecord[] {
    const q = `SELECT * FROM settlements WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY updated_at LIMIT ?`;
    return (this.db.prepare(q).all(...states, limit) as Row[]).map(fromRow);
  }

  findByTx(hash: Hex): SettlementRecord | undefined {
    const r = this.db.prepare("SELECT * FROM settlements WHERE tx_hash = ?").get(hash) as Row | undefined;
    return r ? fromRow(r) : undefined;
  }
}

export function eip3009Key(payer: Address, nonce: Hex): string {
  return `eip3009:${payer.toLowerCase()}:${nonce.toLowerCase()}`;
}

export function erc7710Key(leafHash: Hex): string {
  return `erc7710:${leafHash.toLowerCase()}`;
}
