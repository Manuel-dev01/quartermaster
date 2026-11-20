/**
 * Transaction senders. The red team needs real transactions from agent and guardian addresses: a compromised
 * agent submitting `redeemDelegations` itself, Growth revoking a link, the guardian tripping the breaker.
 *
 *   castTxSender      Foundry `cast mktx --legacy` with a qm-* keystore: the key is decrypted inside `cast` only,
 *                     this process sees the signed raw tx. Works on the fork and on Aevum.
 *   impersonatedSender anvil_impersonateAccount + eth_sendTransaction. Fork (440050) only.
 *   localSender       an in-memory viem account (the runner's ephemeral sub-agents; never printed or stored).
 *
 * All sends are legacy (type-0) transactions, as Aevum's own tooling and the facilitator send.
 */
import { execFileSync } from "node:child_process";
import {
  getAddress,
  keccak256,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import { AEVUM_FORK_CHAIN_ID, isRevert, revertReason, translateRevert } from "@quartermaster/x402-aevum";
import type { TxRecord } from "./types";

export interface TxRequest {
  to: Address;
  data?: Hex;
  value?: bigint;
  /** Explicit gas. Required for attacks (estimation would refuse to build a reverting tx). */
  gas: bigint;
}

export interface TxSender {
  /** e.g. "cast:qm-agent-research" */
  label: string;
  address: Address;
  send(tx: TxRequest): Promise<Hex>;
}

export interface SenderEnv {
  client: PublicClient;
  chainId: number;
  repo: string;
  rpcUrl: string;
}

async function gasPrice(client: PublicClient): Promise<bigint> {
  return client.getGasPrice();
}

export function castTxSender(name: string, env: SenderEnv): TxSender {
  if (!/^qm-[a-z0-9-]+$/.test(name)) throw new Error(`Not a qm-* testnet key name: ${name}`);
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: env.repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const address = getAddress(run("bash", ["scripts/qm-keys.sh", "--addr", name]));
  const flags = run("bash", ["scripts/qm-keys.sh", name]).split(/\s+/).filter(Boolean);
  return {
    label: `cast:${name}`,
    address,
    async send(tx) {
      const [nonce, price] = await Promise.all([env.client.getTransactionCount({ address, blockTag: "pending" }), gasPrice(env.client)]);
      const args = [
        "mktx",
        "--legacy",
        "--chain",
        String(env.chainId),
        "--nonce",
        String(nonce),
        "--gas-limit",
        tx.gas.toString(),
        "--gas-price",
        price.toString(),
        "--value",
        (tx.value ?? 0n).toString(),
        "--rpc-url",
        env.rpcUrl,
        ...flags,
        tx.to,
        ...(tx.data && tx.data !== "0x" ? [tx.data] : []),
      ];
      let raw: Hex;
      try {
        raw = run("cast", args) as Hex;
      } catch {
        throw new Error(`cast couldn't sign a transaction with the ${name} keystore (is Foundry installed and the keystore present?).`);
      }
      if (!/^0x[0-9a-f]+$/i.test(raw)) throw new Error(`cast mktx returned something that isn't a raw transaction for ${name}.`);
      const hash = keccak256(raw);
      await env.client.sendRawTransaction({ serializedTransaction: raw });
      return hash;
    },
  };
}

export function impersonatedSender(address: Address, env: SenderEnv): TxSender {
  if (env.chainId !== AEVUM_FORK_CHAIN_ID) throw new Error("Impersonation is a fork cheat; it's only allowed on chain 440050.");
  const a = getAddress(address);
  return {
    label: `impersonate:${a}`,
    address: a,
    async send(tx) {
      await env.client.request({ method: "anvil_impersonateAccount" as never, params: [a] as never });
      const price = await gasPrice(env.client);
      return (await env.client.request({
        method: "eth_sendTransaction" as never,
        params: [
          {
            from: a,
            to: tx.to,
            data: tx.data ?? "0x",
            value: `0x${(tx.value ?? 0n).toString(16)}`,
            gas: `0x${tx.gas.toString(16)}`,
            gasPrice: `0x${price.toString(16)}`,
            type: "0x0",
          },
        ] as never,
      })) as Hex;
    },
  };
}

export function localSender(account: Pick<LocalAccount, "address" | "signTransaction">, env: SenderEnv, label = "ephemeral"): TxSender {
  return {
    label: `local:${label}`,
    address: account.address,
    async send(tx) {
      const [nonce, price] = await Promise.all([env.client.getTransactionCount({ address: account.address, blockTag: "pending" }), gasPrice(env.client)]);
      const raw = await account.signTransaction({
        type: "legacy",
        chainId: env.chainId,
        nonce,
        gasPrice: price,
        gas: tx.gas,
        to: tx.to,
        data: tx.data ?? "0x",
        value: tx.value ?? 0n,
      });
      await env.client.sendRawTransaction({ serializedTransaction: raw });
      return keccak256(raw);
    },
  };
}

export async function waitReceipt(client: PublicClient, hash: Hex, timeoutMs = 180_000): Promise<TransactionReceipt> {
  return client.waitForTransactionReceipt({ hash, pollingInterval: 1_000, timeout: timeoutMs, retryCount: 10 });
}

export function txRecord(label: string, r: TransactionReceipt): TxRecord {
  return { label, hash: r.transactionHash, status: r.status, gasUsed: r.gasUsed.toString(), block: r.blockNumber.toString(), from: r.from };
}

/** A setup or legitimate tx: estimate, add headroom, send, wait, require success. */
export async function sendOk(client: PublicClient, sender: TxSender, label: string, tx: Omit<TxRequest, "gas"> & { gas?: bigint }): Promise<TxRecord> {
  let gas = tx.gas;
  if (gas === undefined) {
    const est = await client.estimateGas({ account: sender.address, to: tx.to, data: tx.data, value: tx.value });
    gas = est + est / 4n + 10_000n;
  }
  const hash = await sender.send({ ...tx, gas });
  const r = await waitReceipt(client, hash);
  if (r.status !== "success") throw new Error(`${label} (${hash}) reverted on chain.`);
  return txRecord(label, r);
}

export type Simulation = { reverted: true; raw?: string; reason: string } | { reverted: false };

/** eth_call the exact tx from the sender. Returns the decoded revert reason in plain language. */
export async function simulate(client: PublicClient, from: Address, tx: Omit<TxRequest, "gas">): Promise<Simulation> {
  try {
    await client.call({ account: from, to: tx.to, data: tx.data, value: tx.value });
    return { reverted: false };
  } catch (err) {
    if (!isRevert(err)) throw err;
    const raw = revertReason(err);
    return { reverted: true, raw, reason: translateRevert(raw) };
  }
}

export interface ForcedAttempt {
  /** The attack tx's on-chain record (status "reverted"), when it was sent. */
  tx?: TxRecord;
  simulation: Simulation;
  /** Set when the attack wasn't sent because the simulation passed (the chain would NOT have refused it). */
  notSent?: string;
}

/**
 * Send a transaction that must be refused by the chain, with explicit gas so it is mined (and reverts) instead of
 * being rejected by estimation. Safety: it is simulated first and NOT sent if the simulation passes, since then the
 * chain would have let the attack through (that is a failed case, and we never pay an attacker for evidence).
 */
export async function sendForced(client: PublicClient, sender: TxSender, label: string, tx: TxRequest): Promise<ForcedAttempt> {
  const simulation = await simulate(client, sender.address, tx);
  if (!simulation.reverted) return { simulation, notSent: "The simulation succeeded, so the attack tx was not sent: the chain would have allowed it." };
  const hash = await sender.send(tx);
  const r = await waitReceipt(client, hash);
  return { simulation, tx: txRecord(label, r) };
}
