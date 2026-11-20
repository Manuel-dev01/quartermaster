/**
 * Facilitator core for x402 v2 `exact` on Aevum: `eip3009` (EOA + ERC-1271 payers) and `erc7710`
 * (MetaMask Delegation Framework chains redeemed by our relayer).
 *
 * Idempotency: every payment has one ledger row keyed by (payer, EIP-3009 nonce) or by the leaf
 * delegation hash. A key that was ever submitted is never sent again without first reconciling the
 * on-chain state (`authorizationState` / LimitedCalls count) and the receipt of the tx we sent.
 */
import {
  decodeEventLog,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  isAddress,
  isAddressEqual,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { delegationManagerAbi, erc1271Abi, limitedCallsAbi, tusd8Abi } from "./abi";
import { toEip155 } from "./caip2";
import {
  ANY_DELEGATE,
  AEVUM_EXPLORER_URL,
  ERC1271_MAGIC,
  MAX_LOG_RANGE,
  SINGLE_DEFAULT_MODE,
  TUSD8,
  X402_VERSION,
  explorerTxUrl,
  type AssetDescriptor,
  type AssetTransferMethod,
} from "./constants";
import { decodePermissionContext, delegationHash, isRootAuthority, transferExecution, type Delegation } from "./delegation";
import { transferWithAuthorizationTypedData } from "./eip3009";
import { REASONS, X402Error, reasonMessage, translateRevert, type ReasonCode } from "./errors";
import type { FinalityProvider } from "./finality";
import { Ledger, eip3009Key, erc7710Key, type LedgerEvent, type SettlementRecord } from "./ledger";
import { BroadcastUncertainError, NonceQueue } from "./nonceQueue";
import { PaymentRateLimiter, type RateLimitConfig } from "./rateLimit";
import { withBackoff, type BackoffOptions } from "./retry";
import { isRevert, revertReason } from "./revert";
import {
  QM_EXTENSION,
  describeZodError,
  eip3009PayloadSchema,
  erc7710PayloadSchema,
  paymentPayloadSchema,
  paymentRequirementsSchema,
  type PaymentPayload,
  type PaymentRequirements,
  type QmSettleExtension,
  type SettleResponse,
  type SettlementStatus,
  type SupportedResponse,
  type VerifyResponse,
} from "./schemas";

export interface FacilitatorOptions {
  client: PublicClient;
  /** Relayer EOA that pays gas and is the erc7710 redeemer. Only ever used to sign transactions. */
  relayer: Pick<LocalAccount, "address" | "signTransaction">;
  /** Chain id of the RPC (checked by the service at startup). */
  chainId: number;
  ledger: Ledger;
  asset?: AssetDescriptor;
  /** erc7710 is enabled only for these DelegationManagers (ours, from deployments/<chain>.json). */
  delegationManagers?: Address[];
  /** LimitedCallsEnforcer address, used to tell whether a single-use leaf has been spent. */
  limitedCallsEnforcer?: Address;
  rateLimits?: RateLimitConfig;
  finality?: FinalityProvider;
  /** How long settle waits for a receipt before answering `settlement_pending`. */
  receiptTimeoutMs?: number;
  receiptPollingMs?: number;
  /** An authorization must stay valid at least this long after verify (seconds). */
  minValiditySeconds?: number;
  maxGas?: Partial<Record<AssetTransferMethod, bigint>>;
  /** How far back (blocks) reconciliation searches for someone else's settling tx. */
  reconcileLookbackBlocks?: bigint;
  backoff?: BackoffOptions;
  explorerUrl?: string;
  /** Structured log sink. Never receives keys; payloads only by id. */
  log?: (event: { level: "info" | "warn" | "error"; msg: string; [k: string]: unknown }) => void;
  now?: () => number;
}

export interface SettlementView {
  id: string;
  method: AssetTransferMethod;
  state: SettlementRecord["state"];
  /** signed → submitted → sequenced → verified (ZK-proven batch), or failed. */
  status: SettlementStatus;
  payer: Address;
  payTo: Address;
  asset: Address;
  amount: string;
  network: string;
  transaction: Hex | null;
  explorerUrl: string | null;
  blockNumber: string | null;
  finality: SettlementRecord["finality"];
  settledBy: SettlementRecord["settledBy"];
  errorReason: string | null;
  errorMessage: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  events: (Omit<LedgerEvent, "at" | "settlementId"> & { at: string })[];
}

type Failure = { ok: false; reason: ReasonCode; message: string; payer?: Address };

interface Prepared {
  ok: true;
  method: AssetTransferMethod;
  key: string;
  payer: Address;
  payTo: Address;
  asset: Address;
  amount: bigint;
  network: string;
  /** The exact transaction the relayer would send. */
  call: { to: Address; data: Hex };
  validBefore: number | null;
  eip3009?: { from: Address; nonce: Hex; signature: Hex; message: Parameters<typeof transferWithAuthorizationTypedData>[2] };
  erc7710?: { dm: Address; chain: Delegation[]; leafHash: Hex; leafLimit: bigint | null };
  payload: PaymentPayload;
  requirements: PaymentRequirements;
}

const fail = (reason: ReasonCode, detail?: string, payer?: Address): Failure => ({ ok: false, reason, message: reasonMessage(reason, detail), payer });

const lc = (s: string) => s.toLowerCase();
const MAX_CHAIN_LENGTH = 8;

export function statusOf(rec: Pick<SettlementRecord, "state" | "finality">): SettlementStatus {
  switch (rec.state) {
    case "received":
    case "verified":
      return "signed";
    case "submitted":
      return "submitted";
    case "sequenced":
      return "sequenced";
    case "settled":
      return rec.finality === "verified" ? "verified" : "sequenced";
    case "failed":
      return "failed";
  }
}

export class Facilitator {
  readonly network: `eip155:${number}`;
  readonly asset: AssetDescriptor;
  readonly queue: NonceQueue;
  readonly ledger: Ledger;
  private readonly client: PublicClient;
  private readonly dms: Address[];
  private readonly limiter: PaymentRateLimiter;
  private readonly inflight = new Map<string, Promise<SettleResponse>>();
  private readonly now: () => number;
  private readonly maxGas: Record<AssetTransferMethod, bigint>;

  constructor(private readonly o: FacilitatorOptions) {
    this.client = o.client;
    this.network = toEip155(o.chainId);
    this.asset = o.asset ?? TUSD8;
    this.ledger = o.ledger;
    this.dms = (o.delegationManagers ?? []).map((a) => getAddress(a));
    this.limiter = new PaymentRateLimiter(o.rateLimits ?? {});
    this.now = o.now ?? Date.now;
    this.maxGas = { eip3009: 300_000n, erc7710: 1_500_000n, ...o.maxGas };
    this.queue = new NonceQueue({
      client: o.client,
      account: o.relayer,
      chainId: o.chainId,
      backoff: o.backoff,
      receiptTimeoutMs: o.receiptTimeoutMs,
      pollingIntervalMs: o.receiptPollingMs,
    });
  }

  get relayerAddress(): Address {
    return this.o.relayer.address;
  }

  get methods(): AssetTransferMethod[] {
    return this.dms.length ? ["eip3009", "erc7710"] : ["eip3009"];
  }

  supported(): SupportedResponse {
    return {
      kinds: [
        {
          x402Version: X402_VERSION,
          scheme: "exact",
          network: this.network,
          extra: {
            assetTransferMethods: this.methods,
            assets: [{ address: this.asset.address, symbol: this.asset.symbol, decimals: this.asset.decimals, ...this.asset.eip712 }],
            // erc7710: the leaf delegation must name this redeemer and one of these managers
            ...(this.dms.length ? { delegationManagers: this.dms, delegate: this.relayerAddress } : {}),
          },
        },
      ],
      extensions: [],
      signers: { "eip155:*": [this.relayerAddress] },
    };
  }

  private log(level: "info" | "warn" | "error", msg: string, fields: Record<string, unknown> = {}) {
    this.o.log?.({ level, msg, ...fields });
  }

  private nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  // ================================================================ static checks

  /** Everything that can be checked without the chain. */
  prepare(rawPayload: unknown, rawRequirements: unknown): Prepared | Failure {
    const p = paymentPayloadSchema.safeParse(rawPayload);
    if (!p.success) {
      const v = (rawPayload as { x402Version?: unknown } | null)?.x402Version;
      if (v !== undefined && v !== 2) return fail("invalid_x402_version");
      return fail("invalid_payload", describeZodError(p.error));
    }
    const r = paymentRequirementsSchema.safeParse(rawRequirements);
    if (!r.success) return fail("invalid_payment_requirements", describeZodError(r.error));
    const payload = p.data;
    const req = r.data;
    const acc = payload.accepted;

    if (req.scheme !== "exact" || acc.scheme !== "exact") return fail("unsupported_scheme", `Only "exact" is supported, got "${req.scheme}".`);
    if (req.network !== this.network || acc.network !== this.network)
      return fail("invalid_network", `This facilitator serves ${this.network}; the payment is for ${acc.network}.`);
    const method = (req.extra?.assetTransferMethod ?? "eip3009") as string;
    const accMethod = (acc.extra?.assetTransferMethod ?? "eip3009") as string;
    if (method !== accMethod)
      return fail("invalid_payment_requirements", `The seller asked for ${method} but the payment uses ${accMethod}.`);
    if (!(this.methods as string[]).includes(method)) return fail("unsupported_scheme", `Transfer method "${method}" isn't enabled here.`);
    if (acc.amount !== req.amount) return fail("invalid_payment_requirements", `The payment was built for amount ${acc.amount}, the seller asks ${req.amount}.`);
    if (lc(acc.payTo) !== lc(req.payTo))
      return fail("invalid_exact_evm_payload_recipient_mismatch", `The payment was built for ${acc.payTo}, the seller asks for ${req.payTo}.`);
    if (lc(acc.asset) !== lc(req.asset)) return fail("invalid_exact_evm_payload_asset_mismatch");
    if (!isAddress(req.payTo)) return fail("invalid_payment_requirements", "payTo must be an EVM address.");
    if (!isAddress(req.asset) || !isAddressEqual(req.asset, this.asset.address))
      return fail("invalid_exact_evm_payload_asset_mismatch", `Only ${this.asset.symbol} (${this.asset.address}) is accepted.`);
    const payTo = getAddress(req.payTo);
    const amount = BigInt(req.amount);
    if (amount === 0n) return fail("invalid_payment_requirements", "The amount must be greater than zero.");
    const base = { ok: true as const, payTo, asset: this.asset.address, amount, network: this.network, payload, requirements: req };

    if (method === "eip3009") {
      const e = eip3009PayloadSchema.safeParse(payload.payload);
      if (!e.success) return fail("invalid_payload", describeZodError(e.error));
      const { authorization: a, signature } = e.data;
      const from = getAddress(a.from);
      if (!isAddressEqual(a.to, payTo)) return fail("invalid_exact_evm_payload_recipient_mismatch", `Signed for ${a.to}, the seller asks for ${payTo}.`, from);
      if (BigInt(a.value) !== amount)
        return fail("invalid_exact_evm_payload_authorization_value_mismatch", `Signed for ${a.value}, the price is ${amount}.`, from);
      const now = this.nowSeconds();
      if (BigInt(a.validAfter) > BigInt(now)) return fail("invalid_exact_evm_payload_authorization_valid_after", undefined, from);
      if (BigInt(a.validBefore) <= BigInt(now + (this.o.minValiditySeconds ?? 6)))
        return fail("invalid_exact_evm_payload_authorization_valid_before", undefined, from);
      const message = { from, to: payTo, value: amount, validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce };
      return {
        ...base,
        method,
        key: eip3009Key(from, a.nonce),
        payer: from,
        validBefore: Number(BigInt(a.validBefore) > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : BigInt(a.validBefore)),
        call: {
          to: this.asset.address,
          data: encodeFunctionData({
            abi: tusd8Abi,
            functionName: "transferWithAuthorization",
            args: [from, payTo, amount, message.validAfter, message.validBefore, a.nonce, signature],
          }),
        },
        eip3009: { from, nonce: a.nonce, signature, message },
      };
    }

    // erc7710
    const e = erc7710PayloadSchema.safeParse(payload.payload);
    if (!e.success) return fail("invalid_payload", describeZodError(e.error));
    const { delegationManager, permissionContext } = e.data;
    const delegator = getAddress(e.data.delegator);
    const dm = getAddress(delegationManager);
    if (!this.dms.some((d) => isAddressEqual(d, dm))) return fail("invalid_exact_evm_payload_delegation_manager", `Trusted: ${this.dms.join(", ")}.`, delegator);
    let chain: Delegation[];
    try {
      chain = decodePermissionContext(permissionContext);
    } catch {
      return fail("invalid_payload", "permissionContext must be abi.encode(Delegation[]) (leaf first, root last).", delegator);
    }
    // An empty chain would make the manager execute as the relayer itself, spending the relayer's own funds.
    if (chain.length === 0) return fail("invalid_exact_evm_payload_delegation", "The delegation chain is empty.", delegator);
    if (chain.length > MAX_CHAIN_LENGTH) return fail("invalid_exact_evm_payload_delegation", `Chains longer than ${MAX_CHAIN_LENGTH} links aren't accepted.`, delegator);
    const leaf = chain[0]!;
    const root = chain[chain.length - 1]!;
    if (!isAddressEqual(leaf.delegate, this.relayerAddress) && !isAddressEqual(leaf.delegate, ANY_DELEGATE))
      return fail("invalid_exact_evm_payload_delegation", `The leaf delegation must be addressed to this facilitator (${this.relayerAddress}).`, delegator);
    if (!isRootAuthority(root.authority)) return fail("invalid_exact_evm_payload_delegation", "The last delegation must be a root grant.", delegator);
    if (!isAddressEqual(root.delegator, delegator))
      return fail("invalid_exact_evm_payload_delegation", `The root delegator is ${root.delegator}, the payload says ${delegator}.`, delegator);
    const hashes = chain.map(delegationHash);
    for (let i = 0; i < chain.length - 1; i++) {
      if (lc(chain[i]!.authority) !== lc(hashes[i + 1]!))
        return fail("invalid_exact_evm_payload_delegation", `Link ${i} doesn't point at link ${i + 1}.`, delegator);
      const nextDelegate = chain[i + 1]!.delegate;
      if (!isAddressEqual(nextDelegate, ANY_DELEGATE) && !isAddressEqual(chain[i]!.delegator, nextDelegate))
        return fail("invalid_exact_evm_payload_delegation", `Link ${i} is signed by ${chain[i]!.delegator}, who isn't link ${i + 1}'s delegate.`, delegator);
    }
    const lim = this.o.limitedCallsEnforcer;
    const limCaveat = lim ? leaf.caveats.find((c) => isAddressEqual(c.enforcer, lim) && c.terms.length === 66) : undefined;
    return {
      ...base,
      method: "erc7710",
      key: erc7710Key(hashes[0]!),
      payer: delegator,
      validBefore: null,
      call: {
        to: dm,
        data: encodeFunctionData({
          abi: delegationManagerAbi,
          functionName: "redeemDelegations",
          args: [[permissionContext], [SINGLE_DEFAULT_MODE], [transferExecution(this.asset.address, payTo, amount)]],
        }),
      },
      erc7710: { dm, chain, leafHash: hashes[0]!, leafLimit: limCaveat ? BigInt(limCaveat.terms) : null },
    };
  }

  // ================================================================ chain checks

  private read<T>(fn: () => Promise<T>): Promise<T> {
    return withBackoff(fn, this.o.backoff);
  }

  /** Is this payment's authorization already consumed on chain? */
  private async consumed(p: Pick<Prepared, "method" | "eip3009" | "erc7710">): Promise<boolean> {
    if (p.method === "eip3009") {
      const { from, nonce } = p.eip3009!;
      return this.read(() => this.client.readContract({ address: this.asset.address, abi: tusd8Abi, functionName: "authorizationState", args: [from, nonce] }));
    }
    const { dm, leafHash, leafLimit } = p.erc7710!;
    if (leafLimit === null || !this.o.limitedCallsEnforcer) return false;
    const count = await this.read(() =>
      this.client.readContract({ address: this.o.limitedCallsEnforcer!, abi: limitedCallsAbi, functionName: "callCounts", args: [dm, leafHash] }),
    );
    return count >= leafLimit;
  }

  /** On-chain checks + simulation from the relayer address. Read-only. */
  private async checkOnChain(p: Prepared): Promise<Failure | null> {
    const { payer, amount } = p;
    const balanceP = this.read(() => this.client.readContract({ address: this.asset.address, abi: tusd8Abi, functionName: "balanceOf", args: [payer] }));
    const consumedP = this.consumed(p);
    let sigCheck: Promise<Failure | null> = Promise.resolve(null);
    if (p.method === "eip3009") {
      const { from, signature, message } = p.eip3009!;
      sigCheck = (async () => {
        const typed = transferWithAuthorizationTypedData(this.asset, this.o.chainId, message);
        const code = await this.read(() => this.client.getCode({ address: from }));
        if (!code || code === "0x") {
          let signer: Address | undefined;
          try {
            signer = await recoverTypedDataAddress({ ...typed, signature });
          } catch {
            signer = undefined;
          }
          return signer && isAddressEqual(signer, from) ? null : fail("invalid_exact_evm_payload_signature", undefined, from);
        }
        // Smart-account payer (ERC-1271): FiatToken will call isValidSignature(digest, sig) the same way.
        try {
          const magic = await this.read(() =>
            this.client.readContract({ address: from, abi: erc1271Abi, functionName: "isValidSignature", args: [hashTypedData(typed), signature] }),
          );
          return lc(magic) === ERC1271_MAGIC ? null : fail("invalid_exact_evm_payload_signature", "The smart account rejected the signature.", from);
        } catch {
          return fail("invalid_exact_evm_payload_signature", "The smart account rejected the signature.", from);
        }
      })();
    }
    const [balance, consumed, sigFail] = await Promise.all([balanceP, consumedP, sigCheck]);
    if (consumed)
      return fail(p.method === "eip3009" ? "invalid_exact_evm_payload_nonce_used" : "invalid_exact_evm_payload_delegation_used", undefined, payer);
    if (sigFail) return sigFail;
    if (balance < amount) return fail("insufficient_funds", `Balance ${balance}, needs ${amount} (atomic units).`, payer);

    try {
      await this.read(() => this.client.call({ account: this.relayerAddress, to: p.call.to, data: p.call.data }));
    } catch (err) {
      if (!isRevert(err)) throw err;
      return this.revertFailure(p, revertReason(err));
    }
    return null;
  }

  private revertFailure(p: Pick<Prepared, "method" | "payer">, reason: string | undefined): Failure {
    const msg = translateRevert(reason);
    const r = reason ?? "";
    if (/used or canceled/i.test(r)) return fail("invalid_exact_evm_payload_nonce_used", undefined, p.payer);
    if (/LimitedCallsEnforcer:limit-exceeded/.test(r)) return fail("invalid_exact_evm_payload_delegation_used", undefined, p.payer);
    if (/exceeds balance/i.test(r)) return fail("insufficient_funds", undefined, p.payer);
    if (/signature/i.test(r) && p.method === "eip3009") return fail("invalid_exact_evm_payload_signature", undefined, p.payer);
    if (p.method === "erc7710") return { ok: false, reason: "invalid_exact_evm_payload_delegation", message: msg, payer: p.payer };
    return { ok: false, reason: "invalid_transaction_state", message: msg, payer: p.payer };
  }

  // ================================================================ /verify

  async verify(payload: unknown, requirements: unknown): Promise<VerifyResponse> {
    const t0 = this.now();
    const p = this.prepare(payload, requirements);
    if (!p.ok) return this.invalid(p);
    if (!this.limiter.allow(p.payer)) return this.invalid(fail("rate_limited", undefined, p.payer));
    const row = this.ledger.get(p.key);
    if (row && (row.state === "settled" || row.state === "sequenced"))
      return this.invalid(
        fail(p.method === "eip3009" ? "invalid_exact_evm_payload_nonce_used" : "invalid_exact_evm_payload_delegation_used", `Settled in ${row.txHash}.`, p.payer),
      );
    if (row && row.state === "submitted") return this.invalid(fail("payment_in_progress", undefined, p.payer));
    try {
      const f = await this.checkOnChain(p);
      this.log("info", "verify", { key: p.key, ok: !f, reason: f?.reason, ms: this.now() - t0 });
      if (f) return this.invalid(f);
      return { isValid: true, payer: p.payer, extra: { settlementId: p.key, method: p.method } };
    } catch (err) {
      this.log("error", "verify crashed", { key: p.key, err: String(err) });
      return this.invalid(fail("unexpected_verify_error", undefined, p.payer));
    }
  }

  private invalid(f: Failure): VerifyResponse {
    return { isValid: false, invalidReason: f.reason, invalidMessage: f.message, ...(f.payer ? { payer: f.payer } : {}) };
  }

  // ================================================================ /settle

  async settle(payload: unknown, requirements: unknown): Promise<SettleResponse> {
    const p = this.prepare(payload, requirements);
    if (!p.ok) return { success: false, errorReason: p.reason, errorMessage: p.message, ...(p.payer ? { payer: p.payer } : {}), transaction: "", network: this.network };
    const running = this.inflight.get(p.key);
    if (running) return running.then((r) => this.markReplayed(r));
    if (!this.ledger.get(p.key) && !this.limiter.allow(p.payer)) return this.settleFailure(p, fail("rate_limited", undefined, p.payer), null);
    const job = this.settleKey(p).finally(() => this.inflight.delete(p.key));
    this.inflight.set(p.key, job);
    return job;
  }

  private markReplayed(r: SettleResponse): SettleResponse {
    const ext = r.extensions?.[QM_EXTENSION] as QmSettleExtension | undefined;
    return ext ? { ...r, extensions: { ...r.extensions, [QM_EXTENSION]: { ...ext, replayed: true } } } : r;
  }

  private async settleKey(p: Prepared): Promise<SettleResponse> {
    const t0 = this.now();
    let row = this.ledger.get(p.key);
    if (row) {
      // Reconcile before anything else; never send a second tx for a key without knowing what the first did.
      if (row.state === "submitted" || row.state === "sequenced") row = await this.reconcileRecord(row);
      if (row.state === "settled") return this.fromRecord(row, true);
      if (row.state === "submitted") return this.fromRecord(row, true); // still pending
      if (row.state === "received" || row.state === "verified") {
        // Left over from a crash before any broadcast (rows become `submitted` before the tx is sent).
        row = this.ledger.transition(row.id, "failed", { errorReason: "unexpected_settle_error", errorMessage: "Interrupted before broadcast." });
      }
      if (row.state === "failed") {
        if (await this.consumed(p)) {
          row = await this.adoptForeignSettlement(row);
          return this.fromRecord(row, true);
        }
        row = this.ledger.transition(row.id, "received", {}, "new attempt after reconciliation: authorization still unused on chain");
      }
    } else {
      const startBlock = await this.read(() => this.client.getBlockNumber({ cacheTime: 0 })).catch(() => null);
      row = this.ledger.begin({
        id: p.key,
        method: p.method,
        payer: p.payer,
        payTo: p.payTo,
        asset: p.asset,
        amount: p.amount.toString(),
        network: p.network,
        payload: JSON.stringify(p.payload),
        requirements: JSON.stringify(p.requirements),
        validBefore: p.validBefore,
        startBlock: startBlock === null ? null : startBlock.toString(),
      }).record;
    }

    // received → verified
    let f: Failure | null;
    try {
      f = await this.checkOnChain(p);
    } catch (err) {
      this.log("error", "settle verify crashed", { key: p.key, err: String(err) });
      f = fail("unexpected_settle_error", "The chain couldn't be read. Nothing was sent.", p.payer);
    }
    if (f) return this.settleFailure(p, f, row);
    this.ledger.transition(p.key, "verified");

    // gas: estimate (also a last re-simulation), refuse trap doors
    let gas: bigint;
    try {
      const est = await this.read(() => this.client.estimateGas({ account: this.relayerAddress, to: p.call.to, data: p.call.data }));
      if (est > this.maxGas[p.method]) return this.settleFailure(p, fail("invalid_exact_evm_payload_gas", `Estimated ${est} gas.`, p.payer), row);
      gas = est + est / 4n + 25_000n;
      if (gas > this.maxGas[p.method]) gas = this.maxGas[p.method];
    } catch (err) {
      if (isRevert(err)) return this.settleFailure(p, this.revertFailure(p, revertReason(err)), row);
      return this.settleFailure(p, fail("unexpected_settle_error", "Gas estimation failed. Nothing was sent.", p.payer), row);
    }

    // verified → submitted (persisted before broadcast) → receipt
    let attempts = this.ledger.get(p.key)!.attempts;
    try {
      const sent = await this.queue.sendAndWait(
        { to: p.call.to, data: p.call.data, gas },
        {
          onSigned: (s) => {
            attempts += 1;
            this.ledger.transition(p.key, "submitted", { txHash: s.hash, rawTx: s.raw, relayerNonce: s.nonce, attempts }, `signed relayer nonce ${s.nonce}`);
          },
        },
      );
      this.log("info", "settle sent", { key: p.key, tx: sent.hash, receipt: !!sent.receipt, ms: this.now() - t0 });
      if (!sent.receipt) return this.fromRecord(this.ledger.get(p.key)!, false);
      return this.fromRecord(await this.finalizeReceipt(this.ledger.get(p.key)!, sent.receipt), false);
    } catch (err) {
      const cur = this.ledger.get(p.key)!;
      if (err instanceof BroadcastUncertainError) {
        this.log("warn", "broadcast uncertain", { key: p.key, tx: err.tx.hash });
        return this.fromRecord(cur, false); // submitted, with hash → settlement_pending; the reconciler takes over
      }
      // The node refused the tx (not a transport error): nothing can be on chain under this hash.
      const reason: ReasonCode = err instanceof X402Error ? err.reason : "unexpected_settle_error";
      const message = err instanceof X402Error ? err.message : `${REASONS.unexpected_settle_error} The node rejected the transaction.`;
      this.log("error", "settle broadcast failed", { key: p.key, err: String(err) });
      if (cur.state === "failed") return this.fromRecord(cur, false);
      this.ledger.transition(p.key, "failed", { errorReason: reason, errorMessage: message });
      return this.fromRecord(this.ledger.get(p.key)!, false);
    }
  }

  private settleFailure(p: Prepared, f: Failure, row: SettlementRecord | null): SettleResponse {
    if (row) {
      const cur = this.ledger.get(row.id)!;
      if (cur.state !== "failed") this.ledger.transition(row.id, "failed", { errorReason: f.reason, errorMessage: f.message });
      return this.fromRecord(this.ledger.get(row.id)!, false);
    }
    return { success: false, errorReason: f.reason, errorMessage: f.message, payer: p.payer, transaction: "", network: this.network };
  }

  // ================================================================ receipts & reconciliation

  /** Does the receipt contain asset.Transfer(payer → payTo, amount)? */
  private hasExpectedTransfer(rec: Pick<SettlementRecord, "payer" | "payTo" | "amount" | "asset">, receipt: TransactionReceipt): boolean {
    for (const l of receipt.logs) {
      if (!isAddressEqual(l.address, rec.asset)) continue;
      try {
        const ev = decodeEventLog({ abi: tusd8Abi, data: l.data, topics: l.topics });
        if (ev.eventName !== "Transfer") continue;
        const { from, to, value } = ev.args as { from: Address; to: Address; value: bigint };
        if (isAddressEqual(from, rec.payer) && isAddressEqual(to, rec.payTo) && value === BigInt(rec.amount)) return true;
      } catch {
        /* not ours */
      }
    }
    return false;
  }

  private async finalizeReceipt(row: SettlementRecord, receipt: TransactionReceipt): Promise<SettlementRecord> {
    if (receipt.status === "success") {
      if (row.state === "submitted") row = this.ledger.transition(row.id, "sequenced", { blockNumber: receipt.blockNumber.toString() }, `block ${receipt.blockNumber}`);
      if (this.hasExpectedTransfer(row, receipt)) {
        const finality = (await this.o.finality?.(receipt.blockNumber).catch(() => null)) ?? "sequenced";
        return this.ledger.transition(row.id, "settled", { settledBy: "self", finality }, `transfer of ${row.amount} to ${row.payTo} confirmed`);
      }
      this.log("error", "settled tx moved the wrong funds", { key: row.id, tx: receipt.transactionHash });
      return this.ledger.transition(row.id, "failed", {
        errorReason: "unexpected_settle_error",
        errorMessage: `${REASONS.unexpected_settle_error} The transaction succeeded but didn't move exactly ${row.amount} to ${row.payTo}.`,
      });
    }
    // reverted: maybe someone else used the authorization first (front-run), which still pays payTo
    const p = this.prepareFromRecord(row);
    if (p && (await this.consumed(p))) return this.adoptForeignSettlement(row);
    let message: string = REASONS.invalid_transaction_state;
    if (p) {
      const f = await this.checkOnChain(p).catch(() => null);
      if (f) message = `${message} ${f.message}`;
    }
    return this.ledger.transition(row.id, "failed", { errorReason: "invalid_transaction_state", errorMessage: message, blockNumber: receipt.blockNumber.toString() });
  }

  private prepareFromRecord(row: SettlementRecord): Prepared | null {
    const p = this.prepare(JSON.parse(row.payload), JSON.parse(row.requirements));
    return p.ok ? p : null;
  }

  /**
   * The authorization was consumed by a transaction that isn't ours (or isn't the one we recorded).
   * Find it via logs (≤ 1,000-block chunks) and accept it only if it moved exactly amount → payTo.
   */
  private async adoptForeignSettlement(row: SettlementRecord): Promise<SettlementRecord> {
    // An RPC error is not "no such tx": leave the row as it is so the next reconcile pass looks again,
    // rather than marking a payment that may have been made as failed.
    let tx: TransactionReceipt | null;
    try {
      tx = await this.findSettlingTx(row);
    } catch {
      return row;
    }
    const toFailed = (msg: string) =>
      row.state === "failed"
        ? this.ledger.update(row.id, { errorReason: row.method === "eip3009" ? "invalid_exact_evm_payload_nonce_used" : "invalid_exact_evm_payload_delegation_used", errorMessage: msg })
        : this.ledger.transition(row.id, "failed", {
            errorReason: row.method === "eip3009" ? "invalid_exact_evm_payload_nonce_used" : "invalid_exact_evm_payload_delegation_used",
            errorMessage: msg,
          });
    if (!tx) return toFailed(`${row.method === "eip3009" ? REASONS.invalid_exact_evm_payload_nonce_used : REASONS.invalid_exact_evm_payload_delegation_used} No transaction paying ${row.payTo} was found.`);
    if (row.state === "submitted") row = this.ledger.transition(row.id, "sequenced", { blockNumber: tx.blockNumber.toString() });
    return this.ledger.transition(
      row.id,
      "settled",
      { txHash: tx.transactionHash, settledBy: "other", blockNumber: tx.blockNumber.toString(), finality: "sequenced" },
      `authorization consumed by ${tx.transactionHash}, which paid ${row.payTo}`,
    );
  }

  private async findSettlingTx(row: SettlementRecord): Promise<TransactionReceipt | null> {
    const p = this.prepareFromRecord(row);
    if (!p) return null;
    const latest = await this.read(() => this.client.getBlockNumber({ cacheTime: 0 }));
    const lookback = this.o.reconcileLookbackBlocks ?? 20_000n;
    let from = row.startBlock ? BigInt(row.startBlock) : latest - lookback;
    if (from < latest - lookback) from = latest - lookback;
    if (from < 0n) from = 0n;
    for (let start = from; start <= latest; start += MAX_LOG_RANGE) {
      const end = start + MAX_LOG_RANGE - 1n > latest ? latest : start + MAX_LOG_RANGE - 1n;
      const logs =
        p.method === "eip3009"
          ? await this.read(() =>
              this.client.getLogs({
                address: this.asset.address,
                event: tusd8Abi.find((x) => x.type === "event" && x.name === "AuthorizationUsed") as Extract<(typeof tusd8Abi)[number], { name: "AuthorizationUsed" }>,
                args: { authorizer: p.eip3009!.from, nonce: p.eip3009!.nonce },
                fromBlock: start,
                toBlock: end,
              }),
            )
          : await this.read(() =>
              this.client.getLogs({
                address: this.o.limitedCallsEnforcer!,
                event: {
                  type: "event",
                  name: "IncreasedCount",
                  inputs: [
                    { name: "sender", type: "address", indexed: true },
                    { name: "redeemer", type: "address", indexed: true },
                    { name: "delegationHash", type: "bytes32", indexed: true },
                    { name: "limit", type: "uint256", indexed: false },
                    { name: "callCount", type: "uint256", indexed: false },
                  ],
                },
                args: { delegationHash: p.erc7710!.leafHash },
                fromBlock: start,
                toBlock: end,
              }),
            );
      for (const l of logs) {
        if (!l.transactionHash) continue;
        const rc = await this.read(() => this.client.getTransactionReceipt({ hash: l.transactionHash! }));
        if (rc.status === "success" && this.hasExpectedTransfer(row, rc)) return rc;
      }
    }
    return null;
  }

  private async tryReceipt(hash: Hex): Promise<TransactionReceipt | null> {
    try {
      return await this.read(() => this.client.getTransactionReceipt({ hash }));
    } catch {
      return null;
    }
  }

  /** Bring a submitted/sequenced row up to date from the chain. Never sends a *new* transaction. */
  private async reconcileRecord(row: SettlementRecord): Promise<SettlementRecord> {
    if (!row.txHash) return row;
    const receipt = await this.tryReceipt(row.txHash);
    if (receipt) return this.finalizeReceipt(row, receipt);
    if (row.state !== "submitted") return row;
    try {
      await this.client.getTransaction({ hash: row.txHash });
      return row; // still in the pool
    } catch {
      /* unknown to the node: dropped, or never arrived */
    }
    const p = this.prepareFromRecord(row);
    if (p && (await this.consumed(p))) return this.adoptForeignSettlement(row);
    const latestNonce = await this.read(() => this.client.getTransactionCount({ address: this.relayerAddress, blockTag: "latest" }));
    if (row.relayerNonce !== null && latestNonce > row.relayerNonce) {
      // Our nonce was used by a different tx, so our signed tx can never be mined. Safe to try again later.
      return this.ledger.transition(row.id, "failed", { errorReason: "invalid_transaction_state", errorMessage: "The settlement transaction was dropped. Nothing was paid; the payment can be settled again." });
    }
    if (row.rawTx) {
      const r = await this.queue.rebroadcast(row.rawTx).catch(() => "error" as const);
      this.log("warn", "rebroadcast identical tx", { key: row.id, tx: row.txHash, result: r });
      if (r === "nonce-used") {
        return this.ledger.transition(row.id, "failed", { errorReason: "invalid_transaction_state", errorMessage: "The settlement transaction was dropped. Nothing was paid; the payment can be settled again." });
      }
    }
    return row;
  }

  /** Reconcile one settlement (e.g. from the `settlement_pending` loop). */
  async reconcile(id: string): Promise<SettlementRecord | undefined> {
    const row = this.ledger.get(id);
    if (!row || this.inflight.has(id)) return row;
    if (row.state !== "submitted" && row.state !== "sequenced") return row;
    return this.reconcileRecord(row);
  }

  /** One pass of the reconciliation loop over every pending settlement. */
  async reconcilePending(limit = 50): Promise<{ checked: number; settled: number; failed: number }> {
    let settled = 0;
    let failed = 0;
    const rows = this.ledger.listByState(["submitted", "sequenced"], limit);
    for (const row of rows) {
      try {
        const r = await this.reconcile(row.id);
        if (r?.state === "settled") settled++;
        if (r?.state === "failed") failed++;
      } catch (err) {
        this.log("warn", "reconcile failed", { key: row.id, err: String(err) });
      }
    }
    return { checked: rows.length, settled, failed };
  }

  // ================================================================ views

  fromRecord(row: SettlementRecord, replayed: boolean): SettleResponse {
    const ext: QmSettleExtension = {
      settlementId: row.id,
      status: statusOf(row),
      replayed,
      ...(row.txHash ? { explorerUrl: explorerTxUrl(row.txHash, this.o.explorerUrl ?? AEVUM_EXPLORER_URL) } : {}),
    };
    const common = { payer: row.payer, network: this.network, settlementId: row.id, extensions: { [QM_EXTENSION]: ext } };
    if (row.state === "settled")
      return { success: true, transaction: row.txHash ?? "", amount: row.amount, status: "settled", txHash: row.txHash ?? undefined, ...common };
    if (row.state === "submitted" || row.state === "sequenced")
      return {
        success: false,
        errorReason: "settlement_pending",
        errorMessage: REASONS.settlement_pending,
        transaction: row.txHash ?? "",
        status: "pending",
        txHash: row.txHash ?? undefined,
        ...common,
      };
    return {
      success: false,
      errorReason: row.errorReason ?? "unexpected_settle_error",
      errorMessage: row.errorMessage ?? REASONS.unexpected_settle_error,
      transaction: "",
      status: "failed",
      ...common,
    };
  }

  async getSettlement(id: string): Promise<SettlementView | undefined> {
    let row = this.ledger.get(id);
    if (!row) return undefined;
    if (row.state === "settled" && row.finality !== "verified" && row.blockNumber && this.o.finality) {
      const f = await this.o.finality(BigInt(row.blockNumber)).catch(() => null);
      if (f && f !== row.finality) row = this.ledger.update(id, { finality: f });
    }
    const iso = (ms: number) => new Date(ms).toISOString();
    return {
      id: row.id,
      method: row.method,
      state: row.state,
      status: statusOf(row),
      payer: row.payer,
      payTo: row.payTo,
      asset: row.asset,
      amount: row.amount,
      network: row.network,
      transaction: row.txHash,
      explorerUrl: row.txHash ? explorerTxUrl(row.txHash, this.o.explorerUrl ?? AEVUM_EXPLORER_URL) : null,
      blockNumber: row.blockNumber,
      finality: row.finality,
      settledBy: row.settledBy,
      errorReason: row.errorReason,
      errorMessage: row.errorMessage,
      attempts: row.attempts,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
      events: this.ledger.events(id).map((e) => ({ state: e.state, detail: e.detail, at: iso(e.at) })),
    };
  }
}
