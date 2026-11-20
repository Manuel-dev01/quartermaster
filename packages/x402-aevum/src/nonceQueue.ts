/**
 * Single-flight transaction queue for one relayer EOA.
 *
 * - One job at a time per key: sign → persist → broadcast → (optionally) wait for the receipt.
 * - Nonce tracked locally; re-synced from `eth_getTransactionCount(pending)` after any doubt.
 * - The signed raw tx is handed to `onSigned` *before* broadcast so a crash can't lose its hash.
 * - Transport errors re-broadcast the *same* raw tx (same hash, so it can't execute twice).
 * - Legacy (type-0) transactions, as Aevum's own tooling sends.
 */
import { BaseError, keccak256, type Address, type Hex, type LocalAccount, type PublicClient, type TransactionReceipt } from "viem";
import { X402Error } from "./errors";
import { isTransientRpcError, withBackoff, type BackoffOptions } from "./retry";

export interface RelayerTx {
  to: Address;
  data: Hex;
  gas: bigint;
  value?: bigint;
}

export interface SignedTx {
  hash: Hex;
  raw: Hex;
  nonce: number;
}

export interface SendHooks {
  /** Called with each signed tx before it is broadcast (may be called again if the nonce had to be re-synced). */
  onSigned?: (tx: SignedTx) => void | Promise<void>;
  /** Called once the node has accepted the tx. */
  onBroadcast?: (tx: SignedTx) => void | Promise<void>;
}

export interface NonceQueueOptions {
  client: PublicClient;
  account: Pick<LocalAccount, "address" | "signTransaction">;
  chainId: number;
  gasPrice?: () => Promise<bigint>;
  backoff?: BackoffOptions;
  receiptTimeoutMs?: number;
  pollingIntervalMs?: number;
}

/** Broadcast outcome unknown: the tx may or may not be in the pool. Reconcile before doing anything else. */
export class BroadcastUncertainError extends Error {
  override name = "BroadcastUncertainError";
  constructor(readonly tx: SignedTx, readonly cause_: unknown) {
    super("The settlement transaction was signed but the node didn't confirm it received it. It will be reconciled before any retry.");
  }
}

const errText = (e: unknown) => (e instanceof BaseError ? `${e.shortMessage} ${e.details ?? ""} ${e.message}` : e instanceof Error ? e.message : String(e));

export class NonceQueue {
  private nonce: number | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly receiptTimeoutMs: number;
  private readonly pollingIntervalMs: number;
  /** How many jobs are queued or running (for /health). */
  pending = 0;

  constructor(private readonly o: NonceQueueOptions) {
    this.receiptTimeoutMs = o.receiptTimeoutMs ?? 30_000;
    this.pollingIntervalMs = o.pollingIntervalMs ?? 500;
  }

  get address(): Address {
    return this.o.account.address;
  }

  /** Run `job` after every earlier job has finished (single flight). */
  exclusive<T>(job: () => Promise<T>): Promise<T> {
    this.pending++;
    const run = this.tail.then(job, job);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      this.pending--;
    });
  }

  /** Forget the local nonce; the next send reads it from the node. */
  resync() {
    this.nonce = undefined;
  }

  private async nextNonce(): Promise<number> {
    if (this.nonce === undefined) {
      this.nonce = await withBackoff(() => this.o.client.getTransactionCount({ address: this.address, blockTag: "pending" }), this.o.backoff);
    }
    return this.nonce;
  }

  private async sign(tx: RelayerTx, nonce: number, gasPrice: bigint): Promise<SignedTx> {
    const raw = await this.o.account.signTransaction({
      type: "legacy",
      chainId: this.o.chainId,
      nonce,
      gasPrice,
      gas: tx.gas,
      to: tx.to,
      data: tx.data,
      value: tx.value ?? 0n,
    });
    return { raw, hash: keccak256(raw), nonce };
  }

  private async known(hash: Hex): Promise<boolean> {
    try {
      await this.o.client.getTransaction({ hash });
      return true;
    } catch {
      return false;
    }
  }

  /** Broadcast an already-signed tx again (reconciliation). Same hash, so it can only ever execute once. */
  async rebroadcast(raw: Hex): Promise<"accepted" | "known" | "nonce-used"> {
    try {
      await withBackoff(() => this.o.client.sendRawTransaction({ serializedTransaction: raw }), this.o.backoff);
      return "accepted";
    } catch (e) {
      const t = errText(e);
      if (/already known|known transaction|already imported/i.test(t)) return "known";
      if (/nonce too low|nonce is too low|replacement transaction underpriced/i.test(t)) return "nonce-used";
      throw e;
    }
  }

  /** Sign and broadcast inside the single-flight section. Doesn't wait for the receipt. */
  private async sendLocked(tx: RelayerTx, hooks: SendHooks): Promise<SignedTx> {
    const gasPrice = await withBackoff(() => (this.o.gasPrice ? this.o.gasPrice() : this.o.client.getGasPrice()), this.o.backoff);
    for (let resyncs = 0; ; resyncs++) {
      const signed = await this.sign(tx, await this.nextNonce(), gasPrice);
      await hooks.onSigned?.(signed);
      try {
        await withBackoff(() => this.o.client.sendRawTransaction({ serializedTransaction: signed.raw }), {
          ...this.o.backoff,
          isRetryable: isTransientRpcError,
        });
      } catch (e) {
        const t = errText(e);
        if (/already known|known transaction|already imported/i.test(t)) {
          // accepted earlier (e.g. a retried send whose first attempt landed)
        } else if (/nonce too low|nonce is too low|replacement transaction underpriced/i.test(t)) {
          if (!(await this.known(signed.hash))) {
            this.resync();
            if (resyncs < 2) continue; // the old raw can never be mined now (its nonce is taken), so re-signing is safe
            throw new X402Error("relayer_unavailable", "The relayer's nonce kept changing under it.", e);
          }
        } else if (/insufficient funds/i.test(t)) {
          this.resync();
          throw new X402Error("relayer_unavailable", "The relayer account has no tQDAY left for gas.", e);
        } else if (isTransientRpcError(e)) {
          this.resync();
          if (await this.known(signed.hash)) {
            this.nonce = signed.nonce + 1;
            await hooks.onBroadcast?.(signed);
            return signed;
          }
          throw new BroadcastUncertainError(signed, e);
        } else {
          this.resync();
          throw e;
        }
      }
      this.nonce = signed.nonce + 1;
      await hooks.onBroadcast?.(signed);
      return signed;
    }
  }

  async send(tx: RelayerTx, hooks: SendHooks = {}): Promise<SignedTx> {
    return this.exclusive(() => this.sendLocked(tx, hooks));
  }

  /**
   * Send and hold the queue until the receipt arrives (one in-flight tx per relayer), or until the
   * timeout passes. `receipt` is null on timeout: the caller reports `settlement_pending`.
   */
  async sendAndWait(tx: RelayerTx, hooks: SendHooks = {}): Promise<SignedTx & { receipt: TransactionReceipt | null }> {
    return this.exclusive(async () => {
      const signed = await this.sendLocked(tx, hooks);
      const receipt = await this.waitForReceipt(signed.hash);
      return { ...signed, receipt };
    });
  }

  async waitForReceipt(hash: Hex, timeoutMs = this.receiptTimeoutMs): Promise<TransactionReceipt | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        return await this.o.client.getTransactionReceipt({ hash });
      } catch (e) {
        const notFound = (e as { name?: string }).name === "TransactionReceiptNotFoundError";
        if (!notFound && !isTransientRpcError(e)) throw e;
      }
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, this.pollingIntervalMs));
    }
  }
}
