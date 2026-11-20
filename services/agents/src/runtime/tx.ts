/**
 * Plain transactions (escrow, validation, breaker) signed through the SDK's `DelegateSigner` interface: we serialize a
 * legacy (type-0, EIP-155) transaction, the signer signs its raw hash (`cast wallet sign --no-hash` today, the isolated
 * signer service later), and we broadcast. No key ever enters this process.
 *
 * Never blind-retries: a send that fails after broadcast is reconciled by its hash (receipt, then pool) first.
 */
import {
  keccak256,
  parseSignature,
  serializeTransaction,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type TransactionSerializableLegacy,
} from "viem";
import { revertReason } from "@quartermaster/x402-aevum";
import type { DelegateSigner } from "@quartermaster/sdk";

export interface Call {
  to: Address;
  data: Hex;
  value?: bigint;
}

export interface SentTx {
  hash: Hex;
  receipt: TransactionReceipt;
  ok: boolean;
  gasUsed: bigint;
  ms: number;
  /** Simulated revert reason (when the call was expected to fail, or did). */
  reason?: string;
}

export interface SendOptions {
  /** Fixed gas limit (skips estimation; needed to put a known-reverting tx on chain). */
  gas?: bigint;
  /** Send even if the simulation reverts (red-team evidence). Default false: a reverting call throws instead. */
  allowRevert?: boolean;
  onStatus?: (stage: "signed" | "submitted" | "sequenced", detail?: unknown) => void;
}

/** One in-flight tx per sender address, so nonces never collide inside this process. */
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

/** eth_call the tx from `from`; undefined if it succeeds, else the plain revert reason. */
export async function simulate(client: PublicClient, from: Address, c: Call): Promise<string | undefined> {
  try {
    await client.call({ account: from, to: c.to, data: c.data, value: c.value });
    return undefined;
  } catch (err) {
    return revertReason(err) ?? "reverted";
  }
}

export async function sendLegacyTx(client: PublicClient, chainId: number, signer: DelegateSigner, c: Call, o: SendOptions = {}): Promise<SentTx> {
  if (!signer.sign) throw new Error(`The signer for ${signer.address} can't sign raw hashes, so it can't send transactions.`);
  const sign = signer.sign.bind(signer);
  return serial(signer.address.toLowerCase(), async () => {
    const t0 = performance.now();
    const reason = await simulate(client, signer.address, c);
    if (reason && !o.allowRevert) throw new Error(`The transaction would revert: ${reason}`);
    const [nonce, gasPrice] = await Promise.all([client.getTransactionCount({ address: signer.address, blockTag: "pending" }), client.getGasPrice()]);
    const gas = o.gas ?? ((await client.estimateGas({ account: signer.address, to: c.to, data: c.data, value: c.value })) * 13n) / 10n;
    const tx: TransactionSerializableLegacy = { type: "legacy", chainId, nonce, gasPrice, gas, to: c.to, data: c.data, value: c.value ?? 0n };
    const sig = parseSignature(await sign({ hash: keccak256(serializeTransaction(tx)) }));
    const raw = serializeTransaction(tx, sig);
    const hash = keccak256(raw);
    o.onStatus?.("signed", { hash });
    try {
      await client.sendRawTransaction({ serializedTransaction: raw });
    } catch (err) {
      // Maybe it went out anyway (dropped connection): reconcile by hash before reporting a failure.
      const known = await client.getTransaction({ hash }).catch(() => undefined);
      if (!known) throw new Error(`Couldn't broadcast the transaction: ${revertReason(err) ?? String(err)}`);
    }
    o.onStatus?.("submitted", { hash });
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000, pollingInterval: 1_000 });
    o.onStatus?.("sequenced", { hash, block: receipt.blockNumber });
    return { hash, receipt, ok: receipt.status === "success", gasUsed: receipt.gasUsed, ms: Math.round(performance.now() - t0), reason };
  });
}

/** Bound to one chain: what the runtime passes around. */
export interface TxSender {
  send(signer: DelegateSigner, c: Call, o?: SendOptions): Promise<SentTx>;
}

export function txSender(client: PublicClient, chainId: number): TxSender {
  return { send: (signer, c, o) => sendLegacyTx(client, chainId, signer, c, o) };
}
