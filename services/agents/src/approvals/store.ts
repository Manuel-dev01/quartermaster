/**
 * The CFO's approval queue (SQLite via node:sqlite, WAL, shared by the runtime and the CLI).
 *
 *   pending → approved → used
 *          ↘ rejected   ↘ expired (the 10-minute grant ran out unused)
 *          ↘ expired (nobody decided in time)
 *
 * A request holds only typed data: an x402 requirement (payee, amount, asset from the vendor's PaymentRequired,
 * payee confirmed on ERC-8004) or escrow terms (payee read from the registry). The grant is what the CFO signed.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import type { Address, Hex } from "viem";
import type { Delegation } from "@quartermaster/x402-aevum";
import type { EngagementTerms, FundingAuthorization } from "@quartermaster/sdk";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "used";

export interface X402Request {
  kind: "x402";
  url: string;
  vendor: string;
  vendorAgentId: string;
  payTo: Address;
  amount: string;
  asset: Address;
  network: string;
  purpose: string;
}

export interface EscrowRequest {
  kind: "escrow";
  providerAgentId: string;
  provider: string;
  /** bigint fields as decimal strings */
  terms: Record<keyof EngagementTerms, string | number>;
  allowance: string;
  task: string;
}

export type ApprovalRequest = X402Request | EscrowRequest;

export type ApprovalGrant = { kind: "x402"; delegation: Delegation } | { kind: "escrow"; funding: FundingAuthorization };

export interface ApprovalRecord {
  id: string;
  status: ApprovalStatus;
  requester: string;
  requesterAddress: Address;
  createdAt: number;
  /** Unix ms: the request lapses if undecided by then. */
  expiresAt: number;
  summary: string;
  request: ApprovalRequest;
  grant?: ApprovalGrant;
  /** Unix ms: the signed grant itself stops working (10 minutes after approval). */
  grantExpiresAt?: number;
  decidedBy?: string;
  decidedAt?: number;
  reason?: string;
}

const enc = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? { $big: x.toString() } : x));
const dec = <T>(s: string | null | undefined): T | undefined =>
  s ? (JSON.parse(s, (_k, x) => (x && typeof x === "object" && typeof x.$big === "string" && Object.keys(x).length === 1 ? BigInt(x.$big) : x)) as T) : undefined;

export function termsToJson(t: EngagementTerms): EscrowRequest["terms"] {
  return {
    buyer: t.buyer,
    payee: t.payee,
    providerAgentId: t.providerAgentId.toString(),
    amount: t.amount.toString(),
    deadline: t.deadline.toString(),
    validator: t.validator,
    requestHash: t.requestHash,
    minResponse: t.minResponse,
    salt: t.salt,
  };
}

export function termsFromJson(j: EscrowRequest["terms"]): EngagementTerms {
  return {
    buyer: j.buyer as Address,
    payee: j.payee as Address,
    providerAgentId: BigInt(j.providerAgentId),
    amount: BigInt(j.amount),
    deadline: BigInt(j.deadline),
    validator: j.validator as Address,
    requestHash: j.requestHash as Hex,
    minResponse: Number(j.minResponse),
    salt: j.salt as Hex,
  };
}

export class ApprovalStore {
  private readonly db: DatabaseSync;
  constructor(
    path: string,
    private readonly now: () => number = Date.now,
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, requester TEXT NOT NULL, requester_address TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, summary TEXT NOT NULL, request TEXT NOT NULL,
      grant_json TEXT, grant_expires_at INTEGER, decided_by TEXT, decided_at INTEGER, reason TEXT)`);
  }

  close(): void {
    this.db.close();
  }

  enqueue(r: { requester: string; requesterAddress: Address; summary: string; request: ApprovalRequest; waitMs?: number }): ApprovalRecord {
    const id = `apr-${randomBytes(4).toString("hex")}`;
    const t = this.now();
    this.db
      .prepare("INSERT INTO approvals (id, status, requester, requester_address, created_at, expires_at, summary, request) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?)")
      .run(id, r.requester, r.requesterAddress, t, t + (r.waitMs ?? 30 * 60_000), r.summary, enc(r.request));
    return this.get(id)!;
  }

  get(id: string): ApprovalRecord | undefined {
    this.expire();
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  list(status?: ApprovalStatus): ApprovalRecord[] {
    this.expire();
    const rows = (status
      ? this.db.prepare("SELECT * FROM approvals WHERE status = ? ORDER BY created_at").all(status)
      : this.db.prepare("SELECT * FROM approvals ORDER BY created_at").all()) as Record<string, unknown>[];
    return rows.map((r) => this.toRecord(r));
  }

  /** pending → approved, with the CFO's signed grant. */
  approve(id: string, grant: ApprovalGrant, by: string, grantExpiresAt: number): ApprovalRecord {
    const r = this.db
      .prepare("UPDATE approvals SET status = 'approved', grant_json = ?, grant_expires_at = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
      .run(enc(grant), grantExpiresAt, by, this.now(), id);
    if (Number(r.changes) !== 1) throw new Error(`Approval ${id} isn't pending (${this.get(id)?.status ?? "no such request"}).`);
    return this.get(id)!;
  }

  reject(id: string, by: string, reason: string): ApprovalRecord {
    const r = this.db
      .prepare("UPDATE approvals SET status = 'rejected', decided_by = ?, decided_at = ?, reason = ? WHERE id = ? AND status = 'pending'")
      .run(by, this.now(), reason, id);
    if (Number(r.changes) !== 1) throw new Error(`Approval ${id} isn't pending (${this.get(id)?.status ?? "no such request"}).`);
    return this.get(id)!;
  }

  /** approved → used, exactly once (the runtime calls this before spending the grant). */
  markUsed(id: string): void {
    const r = this.db.prepare("UPDATE approvals SET status = 'used' WHERE id = ? AND status = 'approved'").run(id);
    if (Number(r.changes) !== 1) throw new Error(`Approval ${id} can't be used (${this.get(id)?.status ?? "no such request"}).`);
  }

  /** Wait for a decision. Resolves with the record once it's no longer pending, or when `timeoutMs` passes. */
  async waitForDecision(id: string, timeoutMs: number, pollMs = 500): Promise<ApprovalRecord> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = this.get(id);
      if (!r) throw new Error(`No approval request ${id}.`);
      if (r.status !== "pending" || Date.now() >= deadline) return r;
      await new Promise((res) => setTimeout(res, pollMs));
    }
  }

  private expire(): void {
    const t = this.now();
    this.db.prepare("UPDATE approvals SET status = 'expired', reason = 'nobody decided in time' WHERE status = 'pending' AND expires_at <= ?").run(t);
    this.db.prepare("UPDATE approvals SET status = 'expired', reason = 'the approval ran out unused' WHERE status = 'approved' AND grant_expires_at <= ?").run(t);
  }

  private toRecord(r: Record<string, unknown>): ApprovalRecord {
    return {
      id: String(r.id),
      status: r.status as ApprovalStatus,
      requester: String(r.requester),
      requesterAddress: r.requester_address as Address,
      createdAt: Number(r.created_at),
      expiresAt: Number(r.expires_at),
      summary: String(r.summary),
      request: dec<ApprovalRequest>(r.request as string)!,
      grant: dec<ApprovalGrant>(r.grant_json as string | null),
      grantExpiresAt: r.grant_expires_at == null ? undefined : Number(r.grant_expires_at),
      decidedBy: (r.decided_by as string | null) ?? undefined,
      decidedAt: r.decided_at == null ? undefined : Number(r.decided_at),
      reason: (r.reason as string | null) ?? undefined,
    };
  }
}
