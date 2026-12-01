/**
 * The gateway's registry (node:sqlite, WAL): every delegation the org has signed or that we've seen redeemed, sandbox
 * sessions, setup-wizard plans and small cursors. It's the source of the live tree; budgets themselves are always
 * read from the chain.
 *
 * Feeds: the gateway itself (sandbox sessions, console approvals, the sandbox issuer's root), the agents' approvals
 * store (CFO single-use grants), the indexer's RedeemedDelegation events (every link of every paid chain), and
 * `POST /api/registry/delegations` (admin) for runtimes that sign grants off-chain (agents, MCP).
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { getAddress, type Address, type Hex } from "viem";
import { ROOT_AUTHORITY, delegationHash, type Delegation } from "@quartermaster/x402-aevum";

export type NodeKind = "root" | "grant" | "approval" | "leaf";
export type DelegationSource = "gateway" | "sandbox" | "approvals" | "indexer" | "registered" | "bootstrap";

export interface RegistryEntry {
  hash: Hex;
  delegation: Delegation;
  parent: Hex | null;
  kind?: NodeKind;
  label?: string;
  source: DelegationSource;
  /** unix ms when the gateway first saw it */
  createdAt: number;
}

/** Delegation ⇄ JSON (bigint salt as a decimal string), the wire shape used by the signer and the console. */
export function delegationToJson(d: Delegation): Record<string, unknown> {
  return {
    delegate: getAddress(d.delegate),
    delegator: getAddress(d.delegator),
    authority: d.authority,
    caveats: d.caveats.map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms, args: c.args ?? "0x" })),
    salt: d.salt.toString(),
    signature: d.signature ?? "0x",
  };
}

export function delegationFromJson(j: unknown): Delegation {
  const o = j as Record<string, unknown>;
  const cav = (o.caveats as { enforcer: string; terms: string; args?: string }[]) ?? [];
  return {
    delegate: getAddress(String(o.delegate)),
    delegator: getAddress(String(o.delegator)),
    authority: String(o.authority) as Hex,
    caveats: cav.map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms as Hex, args: (c.args ?? "0x") as Hex })),
    salt: BigInt(String(o.salt)),
    signature: (typeof o.signature === "string" ? o.signature : "0x") as Hex,
  };
}

export const isRoot = (d: Pick<Delegation, "authority">) => d.authority.toLowerCase() === ROOT_AUTHORITY.toLowerCase();

export interface SandboxSessionRow {
  address: Address;
  hash: Hex;
  ip: string;
  cap: bigint;
  expiresAt: number;
  createdAt: number;
  chain: Delegation[];
}

export interface SetupPlanRow {
  userOpHash: Hex;
  owner: Address;
  kernel: Address;
  userOp: Record<string, unknown>;
  createdAt: number;
  tx: Hex | null;
  status: string | null;
  gasUsed: string | null;
}

export class Registry {
  readonly db: DatabaseSync;
  constructor(
    path: string,
    private readonly now: () => number = Date.now,
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS delegations (
        hash TEXT PRIMARY KEY COLLATE NOCASE, parent TEXT COLLATE NOCASE, delegator TEXT NOT NULL COLLATE NOCASE,
        delegate TEXT NOT NULL COLLATE NOCASE, kind TEXT, label TEXT, source TEXT NOT NULL, json TEXT NOT NULL,
        created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS delegations_parent ON delegations (parent);
      CREATE TABLE IF NOT EXISTS sandbox_sessions (
        address TEXT NOT NULL COLLATE NOCASE, hash TEXT PRIMARY KEY COLLATE NOCASE, ip TEXT NOT NULL, cap TEXT NOT NULL,
        expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, chain_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS sandbox_address ON sandbox_sessions (address);
      CREATE INDEX IF NOT EXISTS sandbox_created ON sandbox_sessions (created_at);
      CREATE TABLE IF NOT EXISTS setup_plans (
        user_op_hash TEXT PRIMARY KEY COLLATE NOCASE, owner TEXT NOT NULL, kernel TEXT NOT NULL, user_op TEXT NOT NULL,
        created_at INTEGER NOT NULL, tx TEXT, status TEXT, gas_used TEXT);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
  }

  close() {
    this.db.close();
  }

  /** Insert, or fill in a missing kind/label on an existing row (a better-informed source wins only where blank). */
  put(d: Delegation, o: { kind?: NodeKind; label?: string; source: DelegationSource }): Hex {
    const hash = delegationHash(d);
    const parent = isRoot(d) ? null : d.authority;
    this.db
      .prepare(
        `INSERT INTO delegations (hash, parent, delegator, delegate, kind, label, source, json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(hash) DO UPDATE SET kind = COALESCE(delegations.kind, excluded.kind), label = COALESCE(delegations.label, excluded.label),
           json = CASE WHEN delegations.json LIKE '%"signature":"0x"%' THEN excluded.json ELSE delegations.json END`,
      )
      .run(hash, parent, d.delegator, d.delegate, o.kind ?? null, o.label ?? null, o.source, JSON.stringify(delegationToJson(d)), this.now());
    return hash;
  }

  get(hash: Hex): RegistryEntry | undefined {
    const r = this.db.prepare("SELECT * FROM delegations WHERE hash = ?").get(hash) as Record<string, unknown> | undefined;
    return r ? this.entry(r) : undefined;
  }

  all(): RegistryEntry[] {
    return (this.db.prepare("SELECT * FROM delegations ORDER BY created_at").all() as Record<string, unknown>[]).map((r) => this.entry(r));
  }

  /** The chain leaf-first back to a root, using known links only; undefined if an ancestor is unknown. */
  chainOf(hash: Hex, max = 8): Delegation[] | undefined {
    const out: Delegation[] = [];
    let cur: Hex | null = hash;
    while (cur) {
      if (out.length >= max) return undefined;
      const e = this.get(cur);
      if (!e) return undefined;
      out.push(e.delegation);
      cur = e.parent;
    }
    return out;
  }

  private entry(r: Record<string, unknown>): RegistryEntry {
    return {
      hash: r.hash as Hex,
      delegation: delegationFromJson(JSON.parse(String(r.json))),
      parent: (r.parent as Hex | null) ?? null,
      kind: (r.kind as NodeKind | null) ?? undefined,
      label: (r.label as string | null) ?? undefined,
      source: r.source as DelegationSource,
      createdAt: Number(r.created_at),
    };
  }

  // ---------------------------------------------------------------- sandbox sessions
  putSession(s: SandboxSessionRow) {
    this.db
      .prepare("INSERT INTO sandbox_sessions (address, hash, ip, cap, expires_at, created_at, chain_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(s.address, s.hash, s.ip, s.cap.toString(), s.expiresAt, s.createdAt, JSON.stringify(s.chain.map(delegationToJson)));
  }

  /** The newest session for an address. */
  latestSession(address: Address): SandboxSessionRow | undefined {
    const r = this.db.prepare("SELECT * FROM sandbox_sessions WHERE address = ? ORDER BY created_at DESC LIMIT 1").get(address) as Record<string, unknown> | undefined;
    return r ? this.session(r) : undefined;
  }

  /** Sum of caps issued since `sinceMs` (the off-chain daily budget). */
  issuedSince(sinceMs: number): bigint {
    const rows = this.db.prepare("SELECT cap FROM sandbox_sessions WHERE created_at >= ?").all(sinceMs) as { cap: string }[];
    return rows.reduce((s, r) => s + BigInt(r.cap), 0n);
  }

  sessionsSince(sinceMs: number, ip?: string): number {
    const r = (ip
      ? this.db.prepare("SELECT COUNT(*) AS n FROM sandbox_sessions WHERE created_at >= ? AND ip = ?").get(sinceMs, ip)
      : this.db.prepare("SELECT COUNT(*) AS n FROM sandbox_sessions WHERE created_at >= ?").get(sinceMs)) as { n: number };
    return Number(r.n);
  }

  private session(r: Record<string, unknown>): SandboxSessionRow {
    return {
      address: getAddress(String(r.address)),
      hash: r.hash as Hex,
      ip: String(r.ip),
      cap: BigInt(String(r.cap)),
      expiresAt: Number(r.expires_at),
      createdAt: Number(r.created_at),
      chain: (JSON.parse(String(r.chain_json)) as unknown[]).map(delegationFromJson),
    };
  }

  // ---------------------------------------------------------------- setup plans
  putPlan(p: Omit<SetupPlanRow, "tx" | "status" | "gasUsed">) {
    this.db
      .prepare("INSERT OR REPLACE INTO setup_plans (user_op_hash, owner, kernel, user_op, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(p.userOpHash, p.owner, p.kernel, JSON.stringify(p.userOp), p.createdAt);
  }

  getPlan(hash: Hex): SetupPlanRow | undefined {
    const r = this.db.prepare("SELECT * FROM setup_plans WHERE user_op_hash = ?").get(hash) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      userOpHash: r.user_op_hash as Hex,
      owner: getAddress(String(r.owner)),
      kernel: getAddress(String(r.kernel)),
      userOp: JSON.parse(String(r.user_op)) as Record<string, unknown>,
      createdAt: Number(r.created_at),
      tx: (r.tx as Hex | null) ?? null,
      status: (r.status as string | null) ?? null,
      gasUsed: (r.gas_used as string | null) ?? null,
    };
  }

  /** Claim a plan for submission exactly once (status NULL → 'submitting'). */
  claimPlan(hash: Hex): boolean {
    const r = this.db.prepare("UPDATE setup_plans SET status = 'submitting' WHERE user_op_hash = ? AND status IS NULL").run(hash);
    return Number(r.changes) === 1;
  }

  finishPlan(hash: Hex, tx: Hex | null, status: string | null, gasUsed: string | null) {
    this.db.prepare("UPDATE setup_plans SET tx = ?, status = ?, gas_used = ? WHERE user_op_hash = ?").run(tx, status, gasUsed, hash);
  }

  /** Visitor treasuries the setup wizard created (a plan of theirs was sequenced), with their owners. */
  setupKernels(): { kernel: Address; owner: Address }[] {
    const rows = this.db.prepare("SELECT DISTINCT kernel, owner FROM setup_plans WHERE status = 'sequenced'").all() as { kernel: string; owner: string }[];
    return rows.map((r) => ({ kernel: getAddress(r.kernel), owner: getAddress(r.owner) }));
  }

  // ---------------------------------------------------------------- cursors
  getKv(k: string): string | undefined {
    const r = this.db.prepare("SELECT v FROM kv WHERE k = ?").get(k) as { v: string } | undefined;
    return r?.v;
  }

  setKv(k: string, v: string) {
    this.db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
  }
}
