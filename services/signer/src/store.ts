/**
 * The signer's own state (SQLite, git-ignored): delegations it knows (registered grants and everything it signed, so
 * a child can always be traced to its root) and an audit log of every request (signed or refused, with the reason).
 * No key material is ever written here.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAddress, type Address, type Hex } from "viem";
import { delegationHash, type Delegation } from "@quartermaster/x402-aevum";

export interface AuditRow {
  id: number;
  at: string;
  agent: string;
  action: "sign-delegation" | "sign-hash" | "sign-tx" | "register";
  outcome: "signed" | "refused" | "registered";
  code: string | null;
  reason: string | null;
  delegationHash: string | null;
  kind: string | null;
}

const toJson = (d: Delegation) => JSON.stringify({ ...d, salt: d.salt.toString() });
const fromJson = (s: string): Delegation => {
  const o = JSON.parse(s) as Omit<Delegation, "salt"> & { salt: string };
  return {
    delegate: getAddress(o.delegate),
    delegator: getAddress(o.delegator),
    authority: o.authority,
    caveats: o.caveats.map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms, args: c.args ?? "0x" })),
    salt: BigInt(o.salt),
    signature: o.signature,
  };
};

export class SignerStore {
  readonly db: DatabaseSync;
  constructor(path = ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS delegations (
        hash TEXT PRIMARY KEY COLLATE NOCASE,
        delegator TEXT NOT NULL COLLATE NOCASE,
        delegate TEXT NOT NULL COLLATE NOCASE,
        authority TEXT NOT NULL COLLATE NOCASE,
        json TEXT NOT NULL,
        source TEXT NOT NULL,
        added_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delegations_delegate ON delegations (delegate);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        agent TEXT NOT NULL,
        action TEXT NOT NULL,
        outcome TEXT NOT NULL,
        code TEXT,
        reason TEXT,
        delegation_hash TEXT,
        kind TEXT
      );
    `);
  }

  putDelegation(d: Delegation, source: "registered" | "signed"): Hex {
    const hash = delegationHash(d);
    this.db
      .prepare("INSERT OR IGNORE INTO delegations (hash, delegator, delegate, authority, json, source, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(hash, d.delegator, d.delegate, d.authority, toJson(d), source, new Date().toISOString());
    return hash;
  }

  getDelegation(hash: Hex): Delegation | undefined {
    const r = this.db.prepare("SELECT json FROM delegations WHERE hash = ?").get(hash) as { json: string } | undefined;
    return r ? fromJson(r.json) : undefined;
  }

  /** Delegations granted to `delegate` (an agent's own authority). */
  grantsTo(delegate: Address): { hash: Hex; delegation: Delegation; source: string }[] {
    const rows = this.db.prepare("SELECT hash, json, source FROM delegations WHERE delegate = ? ORDER BY added_at").all(delegate) as { hash: Hex; json: string; source: string }[];
    return rows.map((r) => ({ hash: r.hash, delegation: fromJson(r.json), source: r.source }));
  }

  audit(row: Omit<AuditRow, "id" | "at">) {
    this.db
      .prepare("INSERT INTO audit (at, agent, action, outcome, code, reason, delegation_hash, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(new Date().toISOString(), row.agent, row.action, row.outcome, row.code, row.reason, row.delegationHash, row.kind);
  }

  auditLog(o: { agent?: string; limit?: number } = {}): AuditRow[] {
    const limit = Math.min(Math.max(o.limit ?? 100, 1), 1000);
    const rows = (
      o.agent
        ? this.db.prepare(`SELECT * FROM audit WHERE agent = ? ORDER BY id DESC LIMIT ${limit}`).all(o.agent)
        : this.db.prepare(`SELECT * FROM audit ORDER BY id DESC LIMIT ${limit}`).all()
    ) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      at: String(r.at),
      agent: String(r.agent),
      action: r.action as AuditRow["action"],
      outcome: r.outcome as AuditRow["outcome"],
      code: (r.code as string | null) ?? null,
      reason: (r.reason as string | null) ?? null,
      delegationHash: (r.delegation_hash as string | null) ?? null,
      kind: (r.kind as string | null) ?? null,
    }));
  }

  close() {
    this.db.close();
  }
}
