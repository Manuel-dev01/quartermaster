/**
 * The guardian: sends BreakerRegistry stop transactions (quarantineAgent / tripDelegation) as legacy (type-0) txs,
 * one at a time, with the qm-guardian key. The key is held by the facilitator package's sealed signer (address +
 * signTransaction only). Status: signed → submitted → sequenced (receipt) → verified (ZK-proven batch, followed later).
 *
 * It reads before it writes: if this guardian isn't appointed by the realm, or the agent is already quarantined /
 * the hash already tripped, nothing is sent. It refuses to broadcast to Aevum (44005) unless explicitly enabled.
 */
import { keccak256, type Address, type Hex, type PublicClient, type TransactionSerializableLegacy } from "viem";
import { breakerCalls, breakerRegistryAbi, type QmContext } from "@quartermaster/sdk";
import { AEVUM_CHAIN_ID, revertReason, type FinalityProvider } from "@quartermaster/x402-aevum";
import type { Subject } from "./rules";

export interface GuardianKey {
  address: Address;
  signTransaction(tx: TransactionSerializableLegacy): Promise<Hex>;
}

export type TxStage = "signed" | "submitted" | "sequenced" | "verified";

export type GuardianResult =
  | { status: "sequenced"; action: "quarantineAgent" | "tripDelegation"; txHash: Hex; blockNumber: bigint; gasUsed: bigint }
  | { status: "already"; action: "quarantineAgent" | "tripDelegation"; detail: string }
  | { status: "failed"; action: "quarantineAgent" | "tripDelegation"; error: string; txHash?: Hex };

export interface GuardianOptions {
  ctx: QmContext;
  key: GuardianKey;
  /** Must be true to broadcast on Aevum (44005). Forks and local chains don't need it. */
  allowAevum?: boolean;
  receiptTimeoutMs?: number;
  onStage?: (stage: TxStage, txHash: Hex) => void;
}

export class Guardian {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly o: GuardianOptions) {}

  get address() {
    return this.o.key.address;
  }
  private get client(): PublicClient {
    return this.o.ctx.client;
  }

  /** Serialised so nonces never collide. */
  stop(s: Subject, reason: string, onStage?: (stage: TxStage, txHash: Hex) => void): Promise<GuardianResult> {
    const run = this.queue.then(() => this.send(s, reason, onStage));
    this.queue = run.catch(() => {});
    return run;
  }

  async isGuardian(realm: Address): Promise<boolean> {
    return this.client.readContract({ address: this.o.ctx.breakerRegistry, abi: breakerRegistryAbi, functionName: "isGuardian", args: [realm, this.address] });
  }

  private async send(s: Subject, reason: string, onStage?: (stage: TxStage, txHash: Hex) => void): Promise<GuardianResult> {
    const { ctx } = this.o;
    const action = s.type === "agent" ? "quarantineAgent" : "tripDelegation";
    const fail = (error: string, txHash?: Hex): GuardianResult => ({ status: "failed", action, error, txHash });
    if (ctx.chainId === AEVUM_CHAIN_ID && !this.o.allowAevum) return fail("Broadcasting to Aevum (44005) is disabled; set QM_WATCHTOWER_LIVE=1 to let the watchtower send guardian transactions.");
    const reg = ctx.breakerRegistry;
    try {
      if (!(await this.isGuardian(s.realm))) return fail(`${this.address} isn't a guardian of treasury ${s.realm}, so it can't stop anything there.`);
      const already =
        s.type === "agent"
          ? await this.client.readContract({ address: reg, abi: breakerRegistryAbi, functionName: "isQuarantined", args: [s.realm, s.agent] })
          : await this.client.readContract({ address: reg, abi: breakerRegistryAbi, functionName: "isTripped", args: [s.realm, s.delegationHash] });
      if (already) return { status: "already", action, detail: s.type === "agent" ? "The agent is already quarantined." : "The delegation is already tripped." };
    } catch {
      return fail("I couldn't read the breaker registry (RPC trouble), so I didn't send anything.");
    }
    const short = reason.length > 160 ? `${reason.slice(0, 157)}...` : reason;
    const call = s.type === "agent" ? breakerCalls.quarantineAgent(ctx, s.realm, s.agent, short) : breakerCalls.tripDelegation(ctx, s.realm, s.delegationHash, short);
    let txHash: Hex | undefined;
    let submitted = false;
    try {
      const [nonce, gasPrice, est] = await Promise.all([
        this.client.getTransactionCount({ address: this.address, blockTag: "pending" }),
        this.client.getGasPrice(),
        this.client.estimateGas({ account: this.address, to: call.to, data: call.data }).catch((e: unknown) => {
          throw new Error(`The transaction would revert: ${revertReason(e) ?? "unknown reason"}`);
        }),
      ]);
      const raw = await this.o.key.signTransaction({ type: "legacy", chainId: ctx.chainId, nonce, gasPrice, gas: (est * 13n) / 10n + 10_000n, to: call.to, data: call.data, value: 0n });
      txHash = keccak256(raw);
      onStage?.("signed", txHash);
      const sent = await this.client.sendRawTransaction({ serializedTransaction: raw });
      txHash = sent;
      submitted = true;
      onStage?.("submitted", sent);
      const r = await this.client.waitForTransactionReceipt({ hash: sent, timeout: this.o.receiptTimeoutMs ?? 60_000, pollingInterval: 1_000 });
      if (r.status !== "success") return fail("The guardian transaction was mined but reverted.", sent);
      onStage?.("sequenced", sent);
      return { status: "sequenced", action, txHash: sent, blockNumber: r.blockNumber, gasUsed: r.gasUsed };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Once the node accepted the tx, a failure here is only the wait for its receipt: say so, so nobody sends a
      // second guardian tx for a stop that may already be in effect.
      if (submitted)
        return fail(`The guardian transaction ${txHash} was sent but its confirmation didn't arrive in time. It may still land: check it on the explorer before trying again.`, txHash);
      return fail(/would revert/.test(msg) ? msg : `The guardian transaction didn't go through: ${msg.split("\n")[0]}`, txHash);
    }
  }
}

/** Poll until the tx's block is in a ZK-verified batch (or give up). Anvil has no zkevm_* RPCs: returns null at once. */
export async function followFinality(provider: FinalityProvider, blockNumber: bigint, o: { intervalMs?: number; maxMs?: number; onVirtual?: () => void } = {}): Promise<"verified" | null> {
  const end = Date.now() + (o.maxMs ?? 3 * 3600_000);
  let virtual = false;
  while (Date.now() < end) {
    const f = await provider(blockNumber);
    if (f === null) return null;
    if (f === "verified") return "verified";
    if (f === "virtual" && !virtual) {
      virtual = true;
      o.onVirtual?.();
    }
    await new Promise((r) => setTimeout(r, o.intervalMs ?? 60_000));
  }
  return null;
}
