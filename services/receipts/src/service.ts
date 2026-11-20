/**
 * ReceiptService: three loops over one SQLite store.
 *   ingest    pull new payments from the indexer API → sign a "sequenced" receipt → webhook receipt.created
 *   finality  poll zkevm_* for receipts below verified → advance the stage, re-sign → webhook receipt.stage_changed
 *             (or receipt.orphaned if the block hash changed)
 *   webhooks  deliver due events (retries and dead letters in webhooks.ts)
 * Off-chain stages (signed, submitted, failed) arrive via reportStatus() from the facilitator.
 */
import { type Address, type Hex, type LocalAccount, formatUnits, getAddress, zeroAddress, zeroHash } from "viem";
import { type ReceiptMessage, receiptId, recoverReceiptSigner, requestHashOf, signReceipt } from "./eip712.ts";
import { type FinalityUpdate, type ZkevmClient, applySnapshot } from "./finality.ts";
import type { IndexedPayment, PaymentSource } from "./source.ts";
import { STAGE_CODE, STATUS_TEXT, type Stage, type Status, TYPICAL_SECONDS_AFTER_BLOCK } from "./stages.ts";
import type { DbRow, ReceiptsStore } from "./store.ts";
import { dispatchDue } from "./webhooks.ts";

export const TUSD8 = "0x456569838f1d43009A91ebA4263147Afd7233483";
const EXPLORER = "https://explorer-test.qday.info";

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}
export const consoleLogger: Logger = {
  info: (msg, d) => console.log(JSON.stringify({ level: "info", t: new Date().toISOString(), msg, ...d })),
  warn: (msg, d) => console.warn(JSON.stringify({ level: "warn", t: new Date().toISOString(), msg, ...d })),
  error: (msg, d) => console.error(JSON.stringify({ level: "error", t: new Date().toISOString(), msg, ...d })),
};
export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export interface ServiceOptions {
  chainId: number;
  account: LocalAccount;
  ingestPollMs?: number;
  finalityPollMs?: number;
  webhookPollMs?: number;
  now?: () => number;
  fetch?: typeof fetch;
}

const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export function messageOf(r: DbRow): ReceiptMessage {
  return {
    authorityChain: JSON.parse(String(r.chain_json)) as Hex[],
    payer: getAddress(String(r.payer)),
    agent: r.agent ? getAddress(String(r.agent)) : zeroAddress,
    payee: getAddress(String(r.payee)),
    amount: BigInt(String(r.amount)),
    asset: getAddress(String(r.asset)),
    purpose: ((r.purpose as string | null) ?? zeroHash) as Hex,
    requestHash: ((r.request_hash as string | null) ?? zeroHash) as Hex,
    txHash: String(r.tx_hash) as Hex,
    logIndex: Number(r.log_index),
    blockNumber: BigInt(Number(r.block_number)),
    batchNumber: BigInt(Number(r.batch_number ?? 0)),
    finalityStage: STAGE_CODE[r.stage as Stage],
    blockTimestamp: BigInt(Number(r.block_timestamp)),
    issuedAt: BigInt(Number(r.issued_at)),
  };
}

export function receiptView(r: DbRow, chainId: number) {
  const msg = messageOf(r);
  const blockMs = Number(r.block_timestamp) * 1000;
  const since = (col: string) => (r[col] === null || r[col] === undefined ? null : Math.max(0, Math.round((Number(r[col]) - blockMs) / 1000)));
  const status = String(r.status) as Status;
  const isTusd8 = String(r.asset).toLowerCase() === TUSD8.toLowerCase();
  return {
    id: String(r.id),
    seq: n(r.seq),
    chainId,
    kind: String(r.kind),
    status,
    statusText: STATUS_TEXT[status],
    stage: String(r.stage),
    ladder: {
      signed: n(r.signed_at),
      submitted: n(r.submitted_at),
      sequenced: n(r.sequenced_at),
      virtual: n(r.virtual_at),
      verified: n(r.verified_at),
      orphaned: n(r.orphaned_at),
    },
    /** Seconds from the block's timestamp to when this service observed each stage. */
    timings: { toVirtualS: since("virtual_at"), toVerifiedS: since("verified_at") },
    typicalSecondsAfterBlock: TYPICAL_SECONDS_AFTER_BLOCK,
    txHash: msg.txHash,
    logIndex: msg.logIndex,
    blockNumber: Number(msg.blockNumber),
    blockHash: String(r.block_hash),
    batchNumber: n(r.batch_number),
    blockTimestamp: Number(msg.blockTimestamp),
    payer: msg.payer,
    agent: r.agent ? msg.agent : null,
    leafDelegate: (r.leaf_delegate as string | null) ?? null,
    redeemer: String(r.redeemer),
    payee: msg.payee,
    asset: msg.asset,
    amount: msg.amount.toString(),
    amountFormatted: isTusd8 ? formatUnits(msg.amount, 6) : null,
    purpose: (r.purpose as string | null) ?? null,
    requestHash: (r.request_hash as string | null) ?? null,
    nonce: (r.nonce as string | null) ?? null,
    authorityChain: msg.authorityChain,
    explorerUrl: `${EXPLORER}/tx/${msg.txHash}`,
    eip712: { domain: { name: "Quartermaster Receipts", version: "1", chainId }, primaryType: "Receipt", message: { ...msg, amount: msg.amount.toString(), blockNumber: msg.blockNumber.toString(), batchNumber: msg.batchNumber.toString(), blockTimestamp: msg.blockTimestamp.toString(), issuedAt: msg.issuedAt.toString() } },
    signature: String(r.signature),
    signer: String(r.signer),
  };
}
export type ReceiptView = ReturnType<typeof receiptView>;

export class ReceiptService {
  readonly store: ReceiptsStore;
  readonly source: PaymentSource;
  readonly zkevm: ZkevmClient;
  readonly opts: Required<Omit<ServiceOptions, "fetch">> & { fetch?: typeof fetch };
  readonly log: Logger;
  readonly health = {
    ingest: { lastOkAt: null as number | null, lastError: null as string | null },
    finality: { lastOkAt: null as number | null, lastError: null as string | null, virtualBatch: null as string | null, verifiedBatch: null as string | null, trustedBatch: null as string | null },
    webhooks: { lastOkAt: null as number | null, lastError: null as string | null },
  };
  private stopped = false;
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(store: ReceiptsStore, source: PaymentSource, zkevm: ZkevmClient, opts: ServiceOptions, log: Logger = consoleLogger) {
    this.store = store;
    this.source = source;
    this.zkevm = zkevm;
    this.log = log;
    this.opts = { ingestPollMs: 2000, finalityPollMs: 15_000, webhookPollMs: 1000, now: Date.now, ...opts };
  }

  get signer(): Address {
    return this.opts.account.address;
  }

  private async sign(row: DbRow): Promise<{ signature: Hex; issued_at: number }> {
    const issued_at = Math.floor(this.opts.now() / 1000);
    const signature = await signReceipt(this.opts.account, this.opts.chainId, messageOf({ ...row, issued_at }));
    return { signature, issued_at };
  }

  // ---------------------------------------------------------------- ingest

  async ingestOnce(limit = 200): Promise<number> {
    const after = Number(this.store.getMeta("indexer_after_id") ?? 0);
    const page = await this.source.fetchAfter(after, limit);
    let created = 0;
    for (const p of page.items) {
      if (p.chainId !== this.opts.chainId) continue;
      if (await this.createReceipt(p)) created++;
    }
    if (page.nextAfterId > after) this.store.setMeta("indexer_after_id", String(page.nextAfterId));
    this.health.ingest = { lastOkAt: this.opts.now(), lastError: null };
    return created;
  }

  private async createReceipt(p: IndexedPayment): Promise<boolean> {
    const id = receiptId(this.opts.chainId, p.txHash as Hex, p.logIndex);
    if (this.store.getReceipt(id)) return false;
    const off = this.store.getPaymentStatus([p.txHash, p.nonce]);
    const now = this.opts.now();
    const base = {
      id, chain_id: p.chainId, kind: p.kind, tx_hash: p.txHash, log_index: p.logIndex, block_number: p.blockNumber, block_hash: p.blockHash,
      block_timestamp: p.blockTimestamp, batch_number: null, payer: p.realm, agent: p.agent, leaf_delegate: p.leafDelegate, redeemer: p.redeemer,
      payee: p.payee, amount: p.amount, asset: p.asset, purpose: p.purpose, request_hash: (off?.request_hash as string | null) ?? null,
      chain_json: JSON.stringify(p.authorityChain), nonce: p.nonce, status: "sequenced", stage: "sequenced", signer: this.signer, indexer_id: p.id,
      signed_at: n(off?.signed_at), submitted_at: n(off?.submitted_at), sequenced_at: now, created_at: now, updated_at: now,
    };
    const { signature, issued_at } = await this.sign(base as unknown as DbRow);
    if (!this.store.insertReceipt({ ...base, signature, issued_at })) return false;
    const view = receiptView(this.store.getReceipt(id)!, this.opts.chainId);
    this.store.enqueue("receipt.created", `receipt:${id}:created`, { type: "receipt.created", receipt: view }, this.opts.now());
    this.log.info("Receipt issued", { id, txHash: p.txHash, amount: p.amount, status: "sequenced" });
    return true;
  }

  // ---------------------------------------------------------------- finality

  async finalityOnce(): Promise<FinalityUpdate[]> {
    const pending = this.store.pendingFinality();
    if (!pending.length) {
      this.health.finality = { ...this.health.finality, lastOkAt: this.opts.now(), lastError: null };
      return [];
    }
    const snap = await this.zkevm.snapshot(pending.map((r) => BigInt(Number(r.block_number))));
    this.health.finality = {
      lastOkAt: this.opts.now(), lastError: null,
      trustedBatch: snap.trustedBatch.toString(), virtualBatch: snap.virtualBatch.toString(), verifiedBatch: snap.verifiedBatch.toString(),
    };
    const updates = applySnapshot(
      pending.map((r) => ({ id: String(r.id), blockNumber: BigInt(Number(r.block_number)), blockHash: String(r.block_hash) as Hex, stage: r.stage as Stage, batch: r.batch_number === null ? null : BigInt(Number(r.batch_number)) })),
      snap,
    );
    for (const u of updates) await this.applyUpdate(u);
    return updates;
  }

  private async applyUpdate(u: FinalityUpdate): Promise<void> {
    const now = this.opts.now();
    const row = this.store.getReceipt(u.id)!;
    if (u.orphaned) {
      this.store.updateReceipt(u.id, { status: "orphaned", orphaned_at: now });
      this.store.enqueue("receipt.orphaned", `receipt:${u.id}:orphaned`, { type: "receipt.orphaned", receipt: receiptView(this.store.getReceipt(u.id)!, this.opts.chainId) }, this.opts.now());
      this.log.warn("Receipt orphaned by a reorg", { id: u.id, txHash: row.tx_hash });
      return;
    }
    const set: DbRow = { batch_number: u.batch === null ? null : Number(u.batch), stage: u.stage, status: u.stage };
    if (u.stageChanged) {
      // A jump (e.g. sequenced → verified in one poll) also passed the skipped stages: stamp them now.
      if (row.virtual_at === null && (u.stage === "virtual" || u.stage === "verified")) set.virtual_at = now;
      if (u.stage === "verified") set.verified_at = now;
    }
    const { signature, issued_at } = await this.sign({ ...row, ...set });
    this.store.updateReceipt(u.id, { ...set, signature, issued_at });
    if (u.stageChanged) {
      const view = receiptView(this.store.getReceipt(u.id)!, this.opts.chainId);
      this.store.enqueue("receipt.stage_changed", `receipt:${u.id}:${u.stage}`, { type: "receipt.stage_changed", from: u.previous, to: u.stage, receipt: view }, this.opts.now());
      this.log.info("Receipt finality advanced", { id: u.id, from: u.previous, to: u.stage, batch: u.batch?.toString(), toVerifiedS: view.timings.toVerifiedS });
    }
  }

  // ---------------------------------------------------------------- off-chain status from the facilitator

  async reportStatus(p: { status: "signed" | "submitted" | "failed"; txHash?: string | null; nonce?: string | null; resource?: string | null; requestHash?: string | null; error?: string | null }) {
    const key = (p.txHash ?? p.nonce)!.toLowerCase();
    const requestHash = p.requestHash ?? (p.resource ? requestHashOf(p.resource) : null);
    const row = this.store.upsertPaymentStatus({ key, txHash: p.txHash, nonce: p.nonce, status: p.status, requestHash, resource: p.resource, error: p.error });
    this.store.enqueue("payment.status", `status:${key}:${p.status}`, { type: "payment.status", status: p.status, statusText: STATUS_TEXT[p.status], txHash: p.txHash ?? null, nonce: p.nonce ?? null, requestHash, error: p.error ?? null }, this.opts.now());
    // If the receipt already exists (status reported late), copy the off-chain facts onto it and re-sign.
    const existing = p.txHash ? this.store.listReceipts({ txHash: p.txHash, limit: 50 }) : [];
    for (const r of existing) {
      const set: DbRow = { signed_at: r.signed_at ?? row.signed_at ?? null, submitted_at: r.submitted_at ?? row.submitted_at ?? null };
      if (requestHash && !r.request_hash) set.request_hash = requestHash;
      const { signature, issued_at } = await this.sign({ ...r, ...set });
      this.store.updateReceipt(String(r.id), { ...set, signature, issued_at });
    }
    return row;
  }

  async verify(id: string): Promise<{ valid: boolean; recovered: Address; expected: Address; reason: string | null } | null> {
    const r = this.store.getReceipt(id);
    if (!r) return null;
    const recovered = await recoverReceiptSigner(this.opts.chainId, messageOf(r), String(r.signature) as Hex);
    const valid = recovered === this.signer && String(r.signer).toLowerCase() === this.signer.toLowerCase();
    return { valid, recovered, expected: this.signer, reason: valid ? null : "The signature wasn't made by this service's receipts key." };
  }

  // ---------------------------------------------------------------- loops

  private loop(name: "ingest" | "finality" | "webhooks", everyMs: number, fn: () => Promise<unknown>): void {
    let failures = 0;
    const step = async () => {
      if (this.stopped) return;
      let delay = everyMs;
      try {
        await fn();
        failures = 0;
      } catch (e) {
        failures++;
        const msg = e instanceof Error ? e.message : String(e);
        this.health[name].lastError = msg;
        delay = Math.min(60_000, everyMs * 2 ** Math.min(failures, 6)) * (0.5 + Math.random() / 2);
        this.log.error(`Receipts ${name} step failed; retrying`, { attempt: failures, retryInMs: Math.round(delay), error: msg });
      }
      if (!this.stopped) this.timers.set(name, setTimeout(step, delay));
    };
    void step();
  }

  start(): void {
    this.stopped = false;
    this.loop("ingest", this.opts.ingestPollMs, () => this.ingestOnce());
    this.loop("finality", this.opts.finalityPollMs, () => this.finalityOnce());
    this.loop("webhooks", this.opts.webhookPollMs, async () => {
      await dispatchDue(this.store, { ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}), now: this.opts.now });
      this.health.webhooks = { lastOkAt: this.opts.now(), lastError: null };
    });
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
