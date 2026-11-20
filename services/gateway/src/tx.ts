/**
 * Legacy (type-0) transactions from the gateway's operational keys (guardian, ops), signed by the isolated signer's
 * narrow `POST /sign-tx` (the key's policy names the exact contracts and functions; there is no raw-hash signing for
 * these keys). One in-flight tx per sender, simulate first for a plain revert reason, and never blind-retry: a
 * broadcast that errors is reconciled by its hash before anything is reported.
 *
 * Status: signed → submitted → sequenced (the receipt); "verified" is the receipts service's job.
 */
import { keccak256, type Address, type Hex, type PublicClient, type TransactionReceipt, type TransactionSerializableLegacy } from "viem";
import { revertReason } from "@quartermaster/x402-aevum";

export interface TxKey {
  address: Address;
  signTransaction(tx: TransactionSerializableLegacy & { chainId: number; nonce: number; to: Address }): Promise<Hex>;
}

export interface Call {
  to: Address;
  data: Hex;
}

export interface SentTx {
  hash: Hex;
  receipt: TransactionReceipt;
  ok: boolean;
  gasUsed: bigint;
}

export type TxStage = "signed" | "submitted" | "sequenced";

export interface SendOptions {
  /** Fixed gas limit (handleOps must have one: eth_estimateGas under-sizes it on Aevum). */
  gas?: bigint;
  onStatus?: (stage: TxStage, hash: Hex) => void;
  receiptTimeoutMs?: number;
}

export class TxError extends Error {
  constructor(
    message: string,
    readonly hash?: Hex,
  ) {
    super(message);
  }
}

const locks = new Map<string, Promise<unknown>>();
async function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  locks.set(key, next);
  try {
    return await next;
  } finally {
    if (locks.get(key) === next) locks.delete(key);
  }
}

export async function simulate(client: PublicClient, from: Address, c: Call, gas?: bigint): Promise<string | undefined> {
  try {
    await client.call({ account: from, to: c.to, data: c.data, gas });
    return undefined;
  } catch (err) {
    return revertReason(err) ?? "reverted";
  }
}

export async function sendTx(client: PublicClient, chainId: number, key: TxKey, c: Call, o: SendOptions = {}): Promise<SentTx> {
  return serial(key.address.toLowerCase(), async () => {
    const why = await simulate(client, key.address, c, o.gas);
    if (why) throw new TxError(`The transaction would revert: ${why}`);
    const [nonce, gasPrice] = await Promise.all([client.getTransactionCount({ address: key.address, blockTag: "pending" }), client.getGasPrice()]);
    const gas = o.gas ?? ((await client.estimateGas({ account: key.address, to: c.to, data: c.data })) * 13n) / 10n;
    const raw = await key.signTransaction({ type: "legacy", chainId, nonce, gasPrice, gas, to: c.to, value: 0n, data: c.data });
    const hash = keccak256(raw);
    o.onStatus?.("signed", hash);
    try {
      await client.sendRawTransaction({ serializedTransaction: raw });
    } catch (err) {
      const known = await client.getTransaction({ hash }).catch(() => undefined);
      if (!known) throw new TxError(`Couldn't broadcast the transaction: ${revertReason(err) ?? (err instanceof Error ? err.message.split("\n")[0] : String(err))}`);
    }
    o.onStatus?.("submitted", hash);
    let receipt: TransactionReceipt;
    try {
      receipt = await client.waitForTransactionReceipt({ hash, timeout: o.receiptTimeoutMs ?? 120_000, pollingInterval: 1_000 });
    } catch {
      throw new TxError("The transaction was sent but hasn't been included yet; check the explorer before trying again.", hash);
    }
    o.onStatus?.("sequenced", hash);
    return { hash, receipt, ok: receipt.status === "success", gasUsed: receipt.gasUsed };
  });
}
