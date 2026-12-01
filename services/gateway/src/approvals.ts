/**
 * The CFO approvals inbox, on the agents' own queue (services/agents approvals store, the same SQLite file the agent
 * runtime, the MCP server and the CLI use).
 *
 *  - Demo org: the gateway approves with qm-cfo through the signer (the agents' `approveRequest`: every typed field is
 *    re-checked against the chain before the CFO signs exactly one thing).
 *  - Own org: `draft()` hands out the Kernel-wrapped hash of the exact grant; the treasury owner's wallet signs it; the
 *    gateway checks the signature with ERC-1271 on the treasury before recording the approval.
 *  - Escrow hires: once approved, the fee must be funded on chain. A runtime waiting on the request (hiring.ts) takes
 *    it within ~0.5 s; if nobody has taken it after a grace period (e.g. a request filed over MCP), the gateway claims
 *    it (`markUsed`) and sends `fund(...)` from the ops key. Idempotent: the engagement and authorization state are read
 *    first, and an authorization used elsewhere is never retried.
 */
import { randomBytes } from "node:crypto";
import { getAddress, hashTypedData, isAddressEqual, parseAbi, type Address, type Hex } from "viem";
import {
  APPROVAL_TTL_SECONDS,
  checkPayeeAgent,
  describeDelegation,
  engagementState,
  escrowCalls,
  escrowFundingTypedData,
  grantSingleUse,
  providerWallet,
  signEscrowFunding,
  type DelegateSigner,
  type PayeePolicy,
  type QmContext,
} from "@quartermaster/sdk";
import { ERC1271_MAGIC, delegationDigest, delegationHash, type Delegation } from "@quartermaster/x402-aevum";
import type { Approval, ApprovalDraft, ApproveResult } from "@quartermaster/api";
import { ApprovalStore, termsFromJson, type ApprovalGrant, type ApprovalRecord } from "../../agents/src/approvals/store.js";
import { approveRequest, describeRequest } from "../../agents/src/approvals/approve.js";
import { assertCanBroadcast } from "./chain";
import type { Labels } from "./labels";
import type { Registry } from "./registry";
import type { SignerHub } from "./signers";
import { approvalLabel, type ApprovalGrantFeed } from "./tree";
import { sendTx } from "./tx";
import { HttpError, iso, tusd } from "./util";

export { ApprovalStore };

export interface ApprovalsDeps {
  ctx: QmContext;
  treasury: Address;
  store: ApprovalStore;
  signers: SignerHub;
  registry: Registry;
  labels: Labels;
  payeePolicy: PayeePolicy;
  live: boolean;
  escrowGraceMs: number;
  approveWaitMs: number;
  /** tx URL prefix; null on chains without an explorer (the local fork). */
  explorerTx: string | null;
  ttlSeconds?: number;
  onChange?: () => void;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

interface DraftRecord {
  approvalId: string;
  kind: "payment" | "escrow";
  salt: string;
  now: string;
  ttl: number;
  hash: Hex;
  createdAt: number;
}

const erc1271Abi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);

/** A DelegateSigner that never signs: it records the hash it was asked for, or answers with a signature for one exact hash. */
function hashSigner(o: { capture?: (h: Hex) => void; answer?: { hash: Hex; signature: Hex } }): DelegateSigner & { sign(a: { hash: Hex }): Promise<Hex> } {
  return {
    address: "0x0000000000000000000000000000000000000000",
    async sign({ hash }) {
      if (o.capture) {
        o.capture(hash);
        return `0x${"00".repeat(65)}`;
      }
      if (!o.answer || o.answer.hash.toLowerCase() !== hash.toLowerCase()) throw new HttpError(409, "The draft no longer matches this approval; ask for a new draft.");
      return o.answer.signature;
    },
    async signTypedData() {
      throw new Error("not used");
    },
  };
}

export class ApprovalsService {
  private readonly funding = new Map<string, Promise<Hex | null>>();
  constructor(private readonly d: ApprovalsDeps) {}

  private ttl() {
    return this.d.ttlSeconds ?? APPROVAL_TTL_SECONDS;
  }

  view(r: ApprovalRecord): Approval {
    const q = r.request;
    const payee = q.kind === "x402" ? q.payTo : String(q.terms.payee);
    return {
      id: r.id,
      kind: q.kind === "x402" ? "payment" : "escrow",
      status: r.status,
      requestedBy: r.requester,
      payee: getAddress(payee),
      payeeLabel: q.kind === "x402" ? q.vendor : q.provider,
      amount: q.kind === "x402" ? q.amount : String(q.terms.amount),
      reason: r.summary,
      createdAt: iso(r.createdAt),
      expiresAt: r.status === "approved" && r.grantExpiresAt ? iso(r.grantExpiresAt) : r.status === "pending" ? iso(r.expiresAt) : null,
    };
  }

  list(): Approval[] {
    return this.d.store
      .list()
      .reverse()
      .map((r) => this.view(r));
  }

  /** CFO single-use grants for the tree. */
  grants(): ApprovalGrantFeed[] {
    return this.d.store.list().flatMap((r) => {
      if (r.grant?.kind !== "x402" || r.request.kind !== "x402") return [];
      return [{ id: r.id, delegation: r.grant.delegation, label: approvalLabel(r.id, r.request.amount, r.request.vendor) }];
    });
  }

  /** The requesting agent's stated purpose per CFO single-use grant (delegation hash, lowercase), for receipt purposes. */
  purposesByGrant(): Map<string, string> {
    const out = new Map<string, string>();
    for (const r of this.d.store.list())
      if (r.grant?.kind === "x402" && r.request.kind === "x402" && r.request.purpose) out.set(delegationHash(r.grant.delegation).toLowerCase(), r.request.purpose);
    return out;
  }

  private record(id: string): ApprovalRecord {
    const r = this.d.store.get(id);
    if (!r) throw new HttpError(404, `There's no approval request ${id}.`);
    return r;
  }

  private result(r: ApprovalRecord, tx: Hex | null): ApproveResult {
    return { approval: this.view(r), delegationHash: r.grant?.kind === "x402" ? delegationHash(r.grant.delegation) : null, tx };
  }

  private afterApproval(r: ApprovalRecord) {
    if (r.grant?.kind === "x402") this.d.registry.put(r.grant.delegation, { kind: "approval", label: approvalLabel(r.id, (r.request as { amount: string }).amount, (r.request as { vendor: string }).vendor), source: "gateway" });
    this.d.onChange?.();
  }

  async approve(id: string, body: { signature?: Hex; draftId?: string }): Promise<ApproveResult> {
    const r0 = this.record(id);
    if (r0.status !== "pending") throw new HttpError(409, `Approval ${id} is ${r0.status}, not pending.`);
    let r: ApprovalRecord;
    if (body.signature || body.draftId) {
      if (!body.signature || !body.draftId) throw new HttpError(400, "An own-org approval needs both draftId (from GET /api/approvals/:id/draft) and the wallet's signature.");
      r = await this.approveWithSignature(r0, body.draftId, body.signature);
    } else {
      const cfo = await this.d.signers.get("cfo");
      try {
        r = await approveRequest(this.d.store, id, { ctx: this.d.ctx, treasury: this.d.treasury, cfo, payeePolicy: this.d.payeePolicy, ttlSeconds: this.ttl(), by: "qm-cfo (console)" });
      } catch (e) {
        throw new HttpError(422, e instanceof Error ? e.message : String(e));
      }
    }
    this.afterApproval(r);
    if (r.grant?.kind !== "escrow") return this.result(r, null);
    // escrow: fund it unless a waiting runtime takes it; answer with the tx if it lands soon enough
    const job = this.fundAfterGrace(r.id);
    const tx = await Promise.race([job.catch(() => null), new Promise<null>((res) => setTimeout(() => res(null), this.d.approveWaitMs))]);
    return this.result(this.record(id), tx);
  }

  reject(id: string, reason?: string): Approval {
    const r = this.record(id);
    if (r.status !== "pending") throw new HttpError(409, `Approval ${id} is ${r.status}, not pending.`);
    const out = this.d.store.reject(id, "CFO (console)", (reason ?? "").slice(0, 200) || "rejected by the CFO");
    this.d.onChange?.();
    return this.view(out);
  }

  // ---------------------------------------------------------------- own org: draft → wallet signature → ERC-1271
  private async build(r: ApprovalRecord, owner: DelegateSigner, salt: bigint, now: bigint): Promise<{ grant: ApprovalGrant; digest: Hex; expiresAtMs: number }> {
    const q = r.request;
    const ttl = this.ttl();
    if (q.kind === "x402") {
      const payee = await checkPayeeAgent(this.d.ctx, getAddress(q.payTo), BigInt(q.vendorAgentId), this.d.payeePolicy);
      if (!payee.ok) throw new HttpError(422, `Not approvable: ${payee.reason}`);
      const delegation = await grantSingleUse(this.d.ctx, { treasury: this.d.treasury, owner, delegate: r.requesterAddress, payee: payee.wallet, amount: BigInt(q.amount), validForSeconds: ttl, now, salt });
      return { grant: { kind: "x402", delegation }, digest: delegationDigest(delegation, this.d.ctx.chainId, this.d.ctx.dep.KernelDelegationManager), expiresAtMs: Number(now + BigInt(ttl)) * 1000 };
    }
    const t = termsFromJson(q.terms);
    if (!isAddressEqual(t.buyer, this.d.treasury)) throw new HttpError(422, `Not approvable: the engagement's buyer ${t.buyer} isn't this treasury.`);
    const wallet = await providerWallet(this.d.ctx, t.providerAgentId, this.d.payeePolicy).catch((e: unknown) => {
      throw new HttpError(422, `Not approvable: ${e instanceof Error ? e.message : String(e)}`);
    });
    if (!isAddressEqual(wallet, t.payee)) throw new HttpError(422, `Not approvable: ${t.payee} isn't agent ${t.providerAgentId}'s registered wallet.`);
    if (t.deadline <= now) throw new HttpError(422, "Not approvable: the engagement deadline has passed.");
    const funding = await signEscrowFunding(this.d.ctx, t, { owner, kind: "kernel", validForSeconds: ttl, now });
    return { grant: { kind: "escrow", funding }, digest: hashTypedData(escrowFundingTypedData(this.d.ctx, t, funding.validAfter, funding.validBefore)), expiresAtMs: Number(funding.validBefore) * 1000 };
  }

  async draft(id: string): Promise<ApprovalDraft> {
    const r = this.record(id);
    if (r.status !== "pending") throw new HttpError(409, `Approval ${id} is ${r.status}, not pending.`);
    const salt = BigInt(`0x${randomBytes(16).toString("hex")}`);
    const now = BigInt(Math.floor(Date.now() / 1000));
    let hash: Hex | undefined;
    const built = await this.build(r, hashSigner({ capture: (h) => (hash = h) }), salt, now);
    const draftId = `drf-${randomBytes(6).toString("hex")}`;
    const rec: DraftRecord = { approvalId: id, kind: r.request.kind === "x402" ? "payment" : "escrow", salt: salt.toString(), now: now.toString(), ttl: this.ttl(), hash: hash!, createdAt: Date.now() };
    this.d.registry.setKv(`draft:${draftId}`, JSON.stringify(rec));
    const summary =
      built.grant.kind === "x402"
        ? describeDelegation(this.d.ctx, built.grant.delegation).map((l) => this.d.labels.annotate(l))
        : describeRequest(r).map((l) => this.d.labels.annotate(l.trim()));
    return {
      approvalId: id,
      draftId,
      kind: rec.kind,
      treasury: this.d.treasury,
      hash: hash!,
      signWith: "Sign `hash` with the treasury owner's key: personal_sign over the 32 raw bytes, or a raw ECDSA signature. Then POST {draftId, signature} to /approve.",
      summary,
      expiresAt: iso(built.expiresAtMs),
    };
  }

  private async approveWithSignature(r: ApprovalRecord, draftId: string, signature: Hex): Promise<ApprovalRecord> {
    const raw = this.d.registry.getKv(`draft:${draftId}`);
    if (!raw) throw new HttpError(404, "There's no such draft; ask for a new one.");
    const rec = JSON.parse(raw) as DraftRecord;
    if (rec.approvalId !== r.id) throw new HttpError(409, "That draft is for a different approval request.");
    if (Date.now() > Number(rec.now) * 1000 + rec.ttl * 1000) throw new HttpError(409, "That draft has expired; ask for a new one.");
    if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new HttpError(400, "The signature must be a 65-byte ECDSA signature (0x + 130 hex characters).");
    const built = await this.build(r, hashSigner({ answer: { hash: rec.hash, signature } }), BigInt(rec.salt), BigInt(rec.now));
    const sig = built.grant.kind === "x402" ? built.grant.delegation.signature : built.grant.funding.signature;
    let ok = false;
    try {
      const v = await this.d.ctx.client.readContract({ address: this.d.treasury, abi: erc1271Abi, functionName: "isValidSignature", args: [built.digest, sig] });
      ok = v.toLowerCase() === ERC1271_MAGIC;
    } catch {
      ok = false;
    }
    if (!ok) throw new HttpError(403, "That signature isn't from the treasury's owner (the treasury's ERC-1271 check refused it).");
    this.d.registry.setKv(`draft:${draftId}`, JSON.stringify({ ...rec, ttl: 0 }));
    return this.d.store.approve(r.id, built.grant, "treasury owner (console wallet)", built.expiresAtMs);
  }

  // ---------------------------------------------------------------- escrow funding
  /** After the grace period, fund the engagement unless someone else has taken the approval. */
  fundAfterGrace(id: string): Promise<Hex | null> {
    let job = this.funding.get(id);
    if (!job) {
      job = new Promise<void>((res) => setTimeout(res, this.d.escrowGraceMs))
        .then(() => this.fundNow(id))
        .finally(() => this.funding.delete(id));
      job.catch((e: unknown) => this.d.log?.("escrow funding failed", { id, err: e instanceof Error ? e.message : String(e) }));
      this.funding.set(id, job);
    }
    return job;
  }

  private async fundNow(id: string): Promise<Hex | null> {
    const r = this.d.store.get(id);
    if (!r || r.status !== "approved" || r.grant?.kind !== "escrow" || r.request.kind !== "escrow") return null; // a runtime took it, or it lapsed
    assertCanBroadcast(this.d.ctx.chainId, this.d.live, "Funding the escrow");
    const ops = await this.d.signers.get("ops");
    const t = termsFromJson(r.request.terms);
    const st = await engagementState(this.d.ctx, t);
    if (st.status !== "none") {
      this.d.store.markUsed(id);
      return null; // already funded (or settled) by someone
    }
    if (st.authorizationUsed) {
      this.d.store.markUsed(id);
      throw new Error("The funding authorization was already used elsewhere; not retrying.");
    }
    this.d.store.markUsed(id); // claim it: from here on only this process funds it
    const sent = await sendTx(this.d.ctx.client, this.d.ctx.chainId, ops, escrowCalls.fund(this.d.ctx, t, r.grant.funding));
    this.d.log?.("escrow funded", { id, tx: sent.hash, ok: sent.ok, gasUsed: sent.gasUsed.toString(), fee: tusd(t.amount) });
    if (!sent.ok) throw new Error(`The escrow funding transaction reverted (${sent.hash}).`);
    this.d.onChange?.();
    return sent.hash;
  }

  /** Approved escrow requests nobody funded (e.g. approved in the CLI for an MCP hire): fund them. */
  sweep(): void {
    const cutoff = Date.now() - this.d.escrowGraceMs;
    for (const r of this.d.store.list("approved"))
      if (r.grant?.kind === "escrow" && (r.decidedAt ?? 0) <= cutoff && !this.funding.has(r.id)) void this.fundAfterGrace(r.id).catch(() => undefined);
  }
}

export type { Delegation };
