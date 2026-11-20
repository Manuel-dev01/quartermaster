/**
 * SQLite storage (node:sqlite, built into Node 22+). Every row carries its block number so a reorg rollback is a
 * `DELETE … WHERE block_number >= fork` on each table. Event-derived rows are keyed by (tx_hash, log_index) and inserted
 * with INSERT OR IGNORE, so re-indexing a range is idempotent.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Address, Hex } from "viem";
import type { WatchEntry } from "./config.ts";
import type { BlockHeader, Decoded } from "./types.ts";

export const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  block INTEGER NOT NULL,
  hash TEXT,
  updated_at INTEGER NOT NULL
);
-- Recent headers we indexed against, for reorg detection (pruned to the reorg window).
CREATE TABLE IF NOT EXISTS blocks (
  number INTEGER PRIMARY KEY,
  hash TEXT NOT NULL COLLATE NOCASE,
  parent_hash TEXT NOT NULL COLLATE NOCASE,
  timestamp INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS watched (
  address TEXT PRIMARY KEY COLLATE NOCASE,
  role TEXT NOT NULL,
  label TEXT,
  added_block INTEGER
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                       -- erc7710 | eip3009
  tx_hash TEXT NOT NULL COLLATE NOCASE,
  log_index INTEGER NOT NULL,               -- the token Transfer log
  block_number INTEGER NOT NULL,
  block_hash TEXT NOT NULL COLLATE NOCASE,
  block_timestamp INTEGER NOT NULL,
  tx_from TEXT NOT NULL COLLATE NOCASE,
  root_delegator TEXT NOT NULL COLLATE NOCASE,
  leaf_delegator TEXT COLLATE NOCASE,
  leaf_delegate TEXT COLLATE NOCASE,
  redeemer TEXT NOT NULL COLLATE NOCASE,
  chain_json TEXT NOT NULL,                 -- delegation hashes, leaf → root
  depth INTEGER NOT NULL,
  purpose TEXT COLLATE NOCASE,
  asset TEXT NOT NULL COLLATE NOCASE,
  payee TEXT NOT NULL COLLATE NOCASE,
  amount TEXT NOT NULL,                     -- base units, decimal string
  nonce TEXT COLLATE NOCASE,
  UNIQUE (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS payments_block ON payments (block_number);
CREATE INDEX IF NOT EXISTS payments_root ON payments (root_delegator);
CREATE INDEX IF NOT EXISTS payments_payee ON payments (payee);
CREATE TABLE IF NOT EXISTS payment_links (
  payment_id INTEGER NOT NULL,
  position INTEGER NOT NULL,                -- 0 = leaf
  delegation_hash TEXT NOT NULL COLLATE NOCASE,
  block_number INTEGER NOT NULL,
  PRIMARY KEY (payment_id, position)
);
CREATE INDEX IF NOT EXISTS payment_links_hash ON payment_links (delegation_hash);
CREATE TABLE IF NOT EXISTS links (
  hash TEXT PRIMARY KEY COLLATE NOCASE,
  delegator TEXT NOT NULL COLLATE NOCASE,
  delegate TEXT NOT NULL COLLATE NOCASE,
  authority TEXT NOT NULL COLLATE NOCASE,
  salt TEXT NOT NULL,
  caveats_json TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  tx_hash TEXT NOT NULL COLLATE NOCASE
);
CREATE INDEX IF NOT EXISTS links_authority ON links (authority);
CREATE TABLE IF NOT EXISTS spends (
  tx_hash TEXT NOT NULL COLLATE NOCASE,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  enforcer TEXT NOT NULL COLLATE NOCASE,
  kind TEXT NOT NULL,                       -- lifetime | period | calls
  delegation_hash TEXT NOT NULL COLLATE NOCASE,
  redeemer TEXT NOT NULL COLLATE NOCASE,
  lim TEXT NOT NULL,
  spent TEXT NOT NULL,
  period_duration INTEGER,
  period_start INTEGER,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS spends_hash ON spends (delegation_hash, block_number, log_index);
CREATE TABLE IF NOT EXISTS revocations (
  tx_hash TEXT NOT NULL COLLATE NOCASE,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_timestamp INTEGER NOT NULL,
  kind TEXT NOT NULL,                       -- disabled | enabled
  delegation_hash TEXT NOT NULL COLLATE NOCASE,
  delegator TEXT NOT NULL COLLATE NOCASE,
  delegate TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS revocations_hash ON revocations (delegation_hash);
CREATE TABLE IF NOT EXISTS breaker_events (
  tx_hash TEXT NOT NULL COLLATE NOCASE,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_timestamp INTEGER NOT NULL,
  kind TEXT NOT NULL,
  realm TEXT NOT NULL COLLATE NOCASE,
  delegation_hash TEXT COLLATE NOCASE,
  agent TEXT COLLATE NOCASE,
  guardian TEXT COLLATE NOCASE,
  by_addr TEXT COLLATE NOCASE,
  enabled INTEGER,
  reason TEXT,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS breaker_hash ON breaker_events (delegation_hash);
CREATE TABLE IF NOT EXISTS userops (
  tx_hash TEXT NOT NULL COLLATE NOCASE,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_timestamp INTEGER NOT NULL,
  user_op_hash TEXT NOT NULL COLLATE NOCASE,
  sender TEXT NOT NULL COLLATE NOCASE,
  paymaster TEXT NOT NULL COLLATE NOCASE,
  nonce TEXT NOT NULL,
  success INTEGER NOT NULL,
  actual_gas_cost TEXT NOT NULL,
  actual_gas_used TEXT NOT NULL,
  revert_reason TEXT,
  bundler TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE TABLE IF NOT EXISTS transfers (
  tx_hash TEXT NOT NULL COLLATE NOCASE,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_timestamp INTEGER NOT NULL,
  token TEXT NOT NULL COLLATE NOCASE,
  from_addr TEXT NOT NULL COLLATE NOCASE,
  to_addr TEXT NOT NULL COLLATE NOCASE,
  value TEXT NOT NULL,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE TABLE IF NOT EXISTS authorizations (
  tx_hash TEXT NOT NULL COLLATE NOCASE,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  token TEXT NOT NULL COLLATE NOCASE,
  authorizer TEXT NOT NULL COLLATE NOCASE,
  nonce TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (tx_hash, log_index)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_hash TEXT NOT NULL COLLATE NOCASE,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_timestamp INTEGER NOT NULL,
  address TEXT NOT NULL COLLATE NOCASE,
  name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  UNIQUE (tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS events_block ON events (block_number);
CREATE INDEX IF NOT EXISTS events_name ON events (name);
CREATE TABLE IF NOT EXISTS reorgs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  detected_at INTEGER NOT NULL,
  fork_block INTEGER NOT NULL,
  old_hash TEXT,
  new_hash TEXT,
  rows_removed INTEGER NOT NULL
);
`;

/** Tables whose rows are rolled back on a reorg. */
const BLOCK_TABLES = ["payments", "payment_links", "links", "spends", "revocations", "breaker_events", "userops", "transfers", "authorizations", "events", "blocks"] as const;

export type Row = Record<string, SQLInputValue | null>;

export class IndexerStore {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
    this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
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

  // ---------------------------------------------------------------- meta / cursor

  getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  getCursor(): { block: bigint; hash: Hex | null } | null {
    const r = this.db.prepare("SELECT block, hash FROM cursor WHERE id = 1").get() as { block: number; hash: string | null } | undefined;
    return r ? { block: BigInt(r.block), hash: (r.hash as Hex) ?? null } : null;
  }

  setCursor(block: bigint, hash: Hex | null): void {
    this.db
      .prepare("INSERT INTO cursor (id, block, hash, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET block = excluded.block, hash = excluded.hash, updated_at = excluded.updated_at")
      .run(Number(block), hash, Math.floor(Date.now() / 1000));
  }

  // ---------------------------------------------------------------- watch list

  addWatch(entries: WatchEntry[], addedBlock: number | null = null): void {
    const s = this.db.prepare(
      "INSERT INTO watched (address, role, label, added_block) VALUES (?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET role = CASE WHEN watched.role = 'discovered' THEN excluded.role ELSE watched.role END, label = COALESCE(excluded.label, watched.label)",
    );
    for (const e of entries) s.run(e.address, e.role, e.label ?? null, addedBlock);
  }

  /** Auto-discovered realms never override a configured role. */
  discover(addresses: Address[], block: number): Address[] {
    const s = this.db.prepare("INSERT OR IGNORE INTO watched (address, role, label, added_block) VALUES (?, 'discovered', NULL, ?)");
    const added: Address[] = [];
    for (const a of addresses) if (Number(s.run(a, block).changes) > 0) added.push(a);
    return added;
  }

  watched(): { address: Address; role: string; label: string | null; added_block: number | null }[] {
    return this.db.prepare("SELECT address, role, label, added_block FROM watched ORDER BY address").all() as never;
  }

  // ---------------------------------------------------------------- blocks / reorgs

  putBlocks(headers: BlockHeader[]): void {
    const s = this.db.prepare("INSERT INTO blocks (number, hash, parent_hash, timestamp) VALUES (?, ?, ?, ?) ON CONFLICT(number) DO UPDATE SET hash = excluded.hash, parent_hash = excluded.parent_hash, timestamp = excluded.timestamp");
    for (const h of headers) s.run(Number(h.number), h.hash, h.parentHash, Number(h.timestamp));
  }

  recentBlocks(fromBlock: bigint): { number: bigint; hash: Hex }[] {
    const rows = this.db.prepare("SELECT number, hash FROM blocks WHERE number >= ? ORDER BY number DESC").all(Number(fromBlock)) as { number: number; hash: string }[];
    return rows.map((r) => ({ number: BigInt(r.number), hash: r.hash as Hex }));
  }

  storedBlock(n: bigint): { number: bigint; hash: Hex; parentHash: Hex } | null {
    const r = this.db.prepare("SELECT number, hash, parent_hash FROM blocks WHERE number = ?").get(Number(n)) as { number: number; hash: string; parent_hash: string } | undefined;
    return r ? { number: BigInt(r.number), hash: r.hash as Hex, parentHash: r.parent_hash as Hex } : null;
  }

  pruneBlocks(below: bigint): void {
    this.db.prepare("DELETE FROM blocks WHERE number < ?").run(Number(below));
  }

  /** Deletes everything at or above `fork` and moves the cursor to fork − 1. Returns rows removed. */
  rollback(fork: bigint, oldHash: Hex | null, newHash: Hex | null): number {
    return this.tx(() => {
      let removed = 0;
      const n = Number(fork);
      for (const t of BLOCK_TABLES) {
        if (t === "payment_links") {
          removed += Number(this.db.prepare("DELETE FROM payment_links WHERE payment_id IN (SELECT id FROM payments WHERE block_number >= ?) OR block_number >= ?").run(n, n).changes);
        } else {
          const col = t === "blocks" ? "number" : "block_number";
          removed += Number(this.db.prepare(`DELETE FROM ${t} WHERE ${col} >= ?`).run(n).changes);
        }
      }
      this.db.prepare("DELETE FROM watched WHERE role = 'discovered' AND added_block >= ?").run(n);
      const prev = this.storedBlock(fork - 1n);
      this.setCursor(fork - 1n, prev?.hash ?? null);
      this.db.prepare("INSERT INTO reorgs (detected_at, fork_block, old_hash, new_hash, rows_removed) VALUES (?, ?, ?, ?, ?)").run(Math.floor(Date.now() / 1000), n, oldHash, newHash, removed);
      return removed;
    });
  }

  // ---------------------------------------------------------------- decoded rows

  /** Writes one chunk's rows, its headers and the new cursor atomically. Returns the number of new payments. */
  writeChunk(d: Decoded, headers: BlockHeader[], cursor: { block: bigint; hash: Hex | null }): number {
    return this.tx(() => {
      const ins = (sql: string, ...v: (SQLInputValue | null)[]) => Number(this.db.prepare(sql).run(...v).changes);
      let newPayments = 0;
      for (const p of d.payments) {
        const changes = ins(
          `INSERT OR IGNORE INTO payments (chain_id, kind, tx_hash, log_index, block_number, block_hash, block_timestamp, tx_from, root_delegator, leaf_delegator, leaf_delegate, redeemer, chain_json, depth, purpose, asset, payee, amount, nonce)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          p.chainId, p.kind, p.txHash, p.logIndex, p.blockNumber, p.blockHash, p.blockTimestamp, p.txFrom, p.rootDelegator, p.leafDelegator, p.leafDelegate, p.redeemer,
          JSON.stringify(p.chain), p.chain.length, p.purpose, p.asset, p.payee, p.amount, p.nonce,
        );
        if (changes > 0) {
          newPayments++;
          const id = (this.db.prepare("SELECT id FROM payments WHERE tx_hash = ? AND log_index = ?").get(p.txHash, p.logIndex) as { id: number }).id;
          p.chain.forEach((h, i) => ins("INSERT OR IGNORE INTO payment_links (payment_id, position, delegation_hash, block_number) VALUES (?, ?, ?, ?)", id, i, h, p.blockNumber));
        }
      }
      for (const l of d.links) {
        ins("INSERT OR IGNORE INTO links (hash, delegator, delegate, authority, salt, caveats_json, block_number, tx_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", l.hash, l.delegator, l.delegate, l.authority, l.salt, JSON.stringify(l.caveats), l.blockNumber, l.txHash);
      }
      for (const s of d.spends) {
        ins("INSERT OR IGNORE INTO spends VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", s.txHash, s.logIndex, s.blockNumber, s.enforcer, s.kind, s.delegationHash, s.redeemer, s.limit, s.spent, s.periodDuration, s.periodStart);
      }
      for (const r of d.revocations) {
        ins("INSERT OR IGNORE INTO revocations VALUES (?, ?, ?, ?, ?, ?, ?, ?)", r.txHash, r.logIndex, r.blockNumber, r.blockTimestamp, r.kind, r.delegationHash, r.delegator, r.delegate);
      }
      for (const b of d.breaker) {
        ins("INSERT OR IGNORE INTO breaker_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", b.txHash, b.logIndex, b.blockNumber, b.blockTimestamp, b.kind, b.realm, b.delegationHash, b.agent, b.guardian, b.by, b.enabled === null ? null : b.enabled ? 1 : 0, b.reason);
      }
      for (const u of d.userops) {
        ins("INSERT OR IGNORE INTO userops VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", u.txHash, u.logIndex, u.blockNumber, u.blockTimestamp, u.userOpHash, u.sender, u.paymaster, u.nonce, u.success ? 1 : 0, u.actualGasCost, u.actualGasUsed, u.revertReason, u.bundler);
      }
      for (const t of d.transfers) {
        ins("INSERT OR IGNORE INTO transfers VALUES (?, ?, ?, ?, ?, ?, ?, ?)", t.txHash, t.logIndex, t.blockNumber, t.blockTimestamp, t.token, t.from, t.to, t.value);
      }
      for (const a of d.authorizations) {
        ins("INSERT OR IGNORE INTO authorizations VALUES (?, ?, ?, ?, ?, ?)", a.txHash, a.logIndex, a.blockNumber, a.token, a.authorizer, a.nonce);
      }
      for (const e of d.events) {
        ins("INSERT OR IGNORE INTO events (tx_hash, log_index, block_number, block_timestamp, address, name, args_json) VALUES (?, ?, ?, ?, ?, ?, ?)", e.txHash, e.logIndex, e.blockNumber, e.blockTimestamp, e.address, e.name, JSON.stringify(e.args));
      }
      this.putBlocks(headers);
      this.setCursor(cursor.block, cursor.hash);
      return newPayments;
    });
  }

  count(table: (typeof BLOCK_TABLES)[number] | "reorgs" | "watched"): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }
}
