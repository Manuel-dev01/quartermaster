/**
 * Alerts and the event log (SQLite, git-ignored), plus HMAC-signed webhooks in the receipts service's format:
 *
 *   x-qday-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 *   x-qday-delivery-id: dlv_<uuid>   (stable across retries)
 *   x-qday-event: watchtower.alert | watchtower.alert_updated
 */
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import type { DenialEvent } from "./events";
import type { TxStage } from "./guardian";

export const SIGNATURE_HEADER = "x-qday-signature";
export const DELIVERY_HEADER = "x-qday-delivery-id";
export const EVENT_HEADER = "x-qday-event";

export function signatureHeader(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex")}`;
}

export type AlertStatus = "pending" | TxStage | "already" | "failed" | "observed" | "skipped";

export interface Alert {
  id: string;
  createdAt: string;
  updatedAt: string;
  realm: Address;
  agent?: Address;
  agentName?: string;
  delegationHash?: Hex;
  action: "quarantineAgent" | "tripDelegation" | "none";
  /** Plain-language summary. */
  message: string;
  trigger?: { count: number; threshold: number; windowSeconds: number; reasons: string[]; sources: string[] };
  status: AlertStatus;
  txHash?: Hex;
  explorer?: string;
  blockNumber?: string;
  error?: string;
}

export interface StoredEvent extends DenialEvent {
  id: number;
  receivedAt: string;
}

export class AlertStore {
  readonly db: DatabaseSync;
  constructor(path = ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        received_at TEXT NOT NULL,
        agent TEXT COLLATE NOCASE,
        realm TEXT COLLATE NOCASE,
        delegation_hash TEXT COLLATE NOCASE,
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_agent ON events (agent);
      CREATE TABLE IF NOT EXISTS alerts (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        realm TEXT NOT NULL COLLATE NOCASE,
        agent TEXT COLLATE NOCASE,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
  }

  addEvent(e: DenialEvent): number {
    const r = this.db
      .prepare("INSERT INTO events (received_at, agent, realm, delegation_hash, source, kind, json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(new Date().toISOString(), e.agent ?? null, e.realm ?? null, e.delegationHash ?? null, e.source, e.kind, JSON.stringify(e));
    return Number(r.lastInsertRowid);
  }

  events(o: { agent?: string; limit?: number } = {}): StoredEvent[] {
    const limit = Math.min(Math.max(o.limit ?? 100, 1), 1000);
    const rows = (o.agent
      ? this.db.prepare(`SELECT id, received_at, json FROM events WHERE agent = ? ORDER BY id DESC LIMIT ${limit}`).all(o.agent)
      : this.db.prepare(`SELECT id, received_at, json FROM events ORDER BY id DESC LIMIT ${limit}`).all()) as { id: number; received_at: string; json: string }[];
    return rows.map((r) => ({ ...(JSON.parse(r.json) as DenialEvent), id: Number(r.id), receivedAt: r.received_at }));
  }

  putAlert(a: Alert) {
    this.db.prepare("INSERT OR REPLACE INTO alerts (id, created_at, realm, agent, json) VALUES (?, ?, ?, ?, ?)").run(a.id, a.createdAt, a.realm, a.agent ?? null, JSON.stringify(a));
  }

  getAlert(id: string): Alert | undefined {
    const r = this.db.prepare("SELECT json FROM alerts WHERE id = ?").get(id) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as Alert) : undefined;
  }

  alerts(o: { realm?: string; agent?: string; limit?: number } = {}): Alert[] {
    const limit = Math.min(Math.max(o.limit ?? 100, 1), 1000);
    const where: string[] = [];
    const args: string[] = [];
    if (o.realm) (where.push("realm = ?"), args.push(o.realm));
    if (o.agent) (where.push("agent = ?"), args.push(o.agent));
    const rows = this.db.prepare(`SELECT json FROM alerts ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ${limit}`).all(...args) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as Alert);
  }

  getMeta(k: string): string | undefined {
    return (this.db.prepare("SELECT v FROM meta WHERE k = ?").get(k) as { v: string } | undefined)?.v;
  }
  setMeta(k: string, v: string) {
    this.db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)").run(k, v);
  }

  close() {
    this.db.close();
  }
}

export interface WebhookOptions {
  url: string;
  secret: string;
  fetch?: typeof fetch;
  attempts?: number;
  baseMs?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Deliver one alert: up to `attempts` tries with exponential backoff and jitter; same delivery id each time. */
export async function sendWebhook(o: WebhookOptions, event: "watchtower.alert" | "watchtower.alert_updated", alert: Alert): Promise<boolean> {
  const doFetch = o.fetch ?? fetch;
  const body = JSON.stringify({ type: event, alert });
  const id = `dlv_${randomUUID()}`;
  const attempts = o.attempts ?? 4;
  for (let i = 0; i < attempts; i++) {
    const t = Math.floor(Date.now() / 1000);
    try {
      const res = await doFetch(o.url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "quartermaster-watchtower/1", [SIGNATURE_HEADER]: signatureHeader(o.secret, t, body), [DELIVERY_HEADER]: id, [EVENT_HEADER]: event },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel().catch(() => {});
      if (res.status >= 200 && res.status < 300) return true;
    } catch {
      /* retry */
    }
    if (i + 1 < attempts) {
      const exp = (o.baseMs ?? 1000) * 2 ** i;
      await new Promise((r) => setTimeout(r, exp / 2 + Math.random() * (exp / 2)));
    }
  }
  o.log?.("webhook delivery failed", { alert: alert.id, event });
  return false;
}
