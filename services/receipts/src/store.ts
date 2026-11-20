import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { RECEIPTS_SCHEMA } from "./schema.ts";

export type DbRow = Record<string, SQLInputValue | null>;

export interface ReceiptInsert {
  id: string;
  chain_id: number;
  kind: string;
  tx_hash: string;
  log_index: number;
  block_number: number;
  block_hash: string;
  block_timestamp: number;
  batch_number: number | null;
  payer: string;
  agent: string | null;
  leaf_delegate: string | null;
  redeemer: string;
  payee: string;
  amount: string;
  asset: string;
  purpose: string | null;
  request_hash: string | null;
  chain_json: string;
  nonce: string | null;
  status: string;
  stage: string;
  signature: string;
  signer: string;
  issued_at: number;
  indexer_id: number;
  signed_at: number | null;
  submitted_at: number | null;
  sequenced_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface WebhookRow {
  id: string;
  url: string;
  secret: string;
  events: string[];
  description: string | null;
  active: boolean;
  created_at: number;
}

export interface DeliveryRow {
  id: string;
  webhook_id: string;
  event: string;
  payload: string;
  attempts: number;
  url: string;
  secret: string;
}

export class ReceiptsStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(RECEIPTS_SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ---------------------------------------------------------------- receipts

  insertReceipt(r: ReceiptInsert): boolean {
    const cols = Object.keys(r);
    const res = this.db.prepare(`INSERT OR IGNORE INTO receipts (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...(Object.values(r) as SQLInputValue[]));
    return Number(res.changes) > 0;
  }

  getReceipt(id: string): DbRow | undefined {
    return this.db.prepare("SELECT rowid AS seq, * FROM receipts WHERE id = ?").get(id.toLowerCase()) as DbRow | undefined;
  }

  listReceipts(f: { status?: string; payer?: string; payee?: string; txHash?: string; afterSeq?: number; limit?: number }): DbRow[] {
    const where = ["rowid > ?"];
    const args: SQLInputValue[] = [f.afterSeq ?? 0];
    for (const [k, col] of [["status", "status"], ["payer", "payer"], ["payee", "payee"], ["txHash", "tx_hash"]] as const) {
      const v = f[k];
      if (v) (where.push(`${col} = ?`), args.push(v));
    }
    return this.db.prepare(`SELECT rowid AS seq, * FROM receipts WHERE ${where.join(" AND ")} ORDER BY rowid LIMIT ${Math.min(f.limit ?? 100, 5000)}`).all(...args) as DbRow[];
  }

  /** Receipts still climbing the ladder (finality not reached and not orphaned). */
  pendingFinality(limit = 200): DbRow[] {
    return this.db.prepare("SELECT * FROM receipts WHERE status IN ('sequenced', 'virtual') ORDER BY block_number LIMIT ?").all(limit) as DbRow[];
  }

  updateReceipt(id: string, set: Record<string, SQLInputValue | null>): void {
    const cols = Object.keys(set);
    this.db.prepare(`UPDATE receipts SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...(Object.values(set) as SQLInputValue[]), Date.now(), id);
  }

  // ---------------------------------------------------------------- off-chain status (signed / submitted / failed)

  getPaymentStatus(keys: (string | null | undefined)[]): DbRow | undefined {
    const ks = keys.filter((k): k is string => !!k);
    if (!ks.length) return undefined;
    return this.db.prepare(`SELECT * FROM payment_status WHERE key IN (${ks.map(() => "?").join(", ")}) OR tx_hash IN (${ks.map(() => "?").join(", ")}) OR nonce IN (${ks.map(() => "?").join(", ")}) ORDER BY updated_at DESC LIMIT 1`).get(...ks, ...ks, ...ks) as DbRow | undefined;
  }

  upsertPaymentStatus(p: { key: string; txHash?: string | null; nonce?: string | null; status: "signed" | "submitted" | "failed"; requestHash?: string | null; resource?: string | null; error?: string | null }): DbRow {
    const now = Date.now();
    const col = p.status === "signed" ? "signed_at" : p.status === "submitted" ? "submitted_at" : "failed_at";
    this.db
      .prepare(
        `INSERT INTO payment_status (key, tx_hash, nonce, status, request_hash, resource, error, ${col}, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET status = excluded.status, tx_hash = COALESCE(excluded.tx_hash, tx_hash), nonce = COALESCE(excluded.nonce, nonce),
           request_hash = COALESCE(excluded.request_hash, request_hash), resource = COALESCE(excluded.resource, resource), error = excluded.error,
           ${col} = COALESCE(${col}, excluded.${col}), updated_at = excluded.updated_at`,
      )
      .run(p.key, p.txHash ?? null, p.nonce ?? null, p.status, p.requestHash ?? null, p.resource ?? null, p.error ?? null, now, now);
    return this.db.prepare("SELECT * FROM payment_status WHERE key = ?").get(p.key) as DbRow;
  }

  // ---------------------------------------------------------------- webhooks

  addWebhook(w: { url: string; secret: string; events: string[]; description?: string | null }): WebhookRow {
    const row: WebhookRow = { id: `wh_${randomUUID()}`, url: w.url, secret: w.secret, events: w.events, description: w.description ?? null, active: true, created_at: Date.now() };
    this.db.prepare("INSERT INTO webhooks (id, url, secret, events_json, description, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)").run(row.id, row.url, row.secret, JSON.stringify(row.events), row.description, row.created_at);
    return row;
  }

  listWebhooks(): WebhookRow[] {
    return (this.db.prepare("SELECT * FROM webhooks ORDER BY created_at").all() as DbRow[]).map((r) => ({
      id: String(r.id), url: String(r.url), secret: String(r.secret), events: JSON.parse(String(r.events_json)) as string[],
      description: (r.description as string | null) ?? null, active: r.active === 1, created_at: Number(r.created_at),
    }));
  }

  deleteWebhook(id: string): boolean {
    return Number(this.db.prepare("UPDATE webhooks SET active = 0 WHERE id = ? AND active = 1").run(id).changes) > 0;
  }

  /** Queues one delivery per matching active subscriber. Idempotent per (subscriber, eventKey). Returns new count. */
  enqueue(event: string, eventKey: string, payload: unknown, now: number = Date.now()): number {
    const body = JSON.stringify(payload);
    let n = 0;
    for (const w of this.listWebhooks()) {
      if (!w.active || !(w.events.includes("*") || w.events.includes(event))) continue;
      const r = this.db
        .prepare("INSERT OR IGNORE INTO deliveries (id, webhook_id, event_key, event, payload, status, attempts, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)")
        .run(`dlv_${randomUUID()}`, w.id, eventKey, event, body, now, now);
      n += Number(r.changes);
    }
    return n;
  }

  dueDeliveries(now: number, limit = 20): DeliveryRow[] {
    return this.db
      .prepare(
        `SELECT d.id, d.webhook_id, d.event, d.payload, d.attempts, w.url, w.secret FROM deliveries d JOIN webhooks w ON w.id = d.webhook_id
         WHERE d.status = 'pending' AND d.next_attempt_at <= ? AND w.active = 1 ORDER BY d.next_attempt_at LIMIT ?`,
      )
      .all(now, limit) as unknown as DeliveryRow[];
  }

  markDelivered(id: string, status: number): void {
    this.db.prepare("UPDATE deliveries SET status = 'delivered', attempts = attempts + 1, last_status = ?, last_error = NULL, delivered_at = ? WHERE id = ?").run(status, Date.now(), id);
  }

  markRetry(id: string, nextAt: number, status: number | null, error: string): void {
    this.db.prepare("UPDATE deliveries SET attempts = attempts + 1, next_attempt_at = ?, last_status = ?, last_error = ? WHERE id = ?").run(nextAt, status, error, id);
  }

  markDead(id: string, status: number | null, error: string): void {
    this.tx(() => {
      this.db.prepare("UPDATE deliveries SET status = 'dead', attempts = attempts + 1, last_status = ?, last_error = ? WHERE id = ?").run(status, error, id);
      this.db
        .prepare("INSERT OR REPLACE INTO dead_letters (delivery_id, webhook_id, event, payload, attempts, last_status, last_error, failed_at) SELECT id, webhook_id, event, payload, attempts, last_status, last_error, ? FROM deliveries WHERE id = ?")
        .run(Date.now(), id);
    });
  }

  deliveries(webhookId?: string): DbRow[] {
    return (webhookId
      ? this.db.prepare("SELECT * FROM deliveries WHERE webhook_id = ? ORDER BY created_at").all(webhookId)
      : this.db.prepare("SELECT * FROM deliveries ORDER BY created_at").all()) as DbRow[];
  }

  deadLetters(): DbRow[] {
    return this.db.prepare("SELECT * FROM dead_letters ORDER BY failed_at").all() as DbRow[];
  }
}
