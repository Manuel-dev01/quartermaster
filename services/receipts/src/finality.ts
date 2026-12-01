/**
 * CDK finality from the node's zkevm_* RPCs. One HTTPS JSON-RPC batch per poll:
 *   zkevm_batchNumber, zkevm_virtualBatchNumber, zkevm_verifiedBatchNumber
 *   + per pending block: zkevm_batchNumberByBlockNumber and eth_getBlockByNumber (to notice a reorg).
 */
import type { Hex } from "viem";
import { type Stage, isForward, stageFor } from "./stages.ts";

export interface ZkevmSnapshot {
  trustedBatch: bigint;
  virtualBatch: bigint;
  verifiedBatch: bigint;
  blocks: Map<bigint, { batch: bigint | null; hash: Hex | null }>;
}

export interface ZkevmClient {
  snapshot(blocks: bigint[]): Promise<ZkevmSnapshot>;
  /** Unix timestamp of a batch (zkevm_getBatchByNumber), or null. */
  batchTimestamp(batch: bigint): Promise<number | null>;
}

type RpcCall = [method: string, params: unknown[]];

export class RpcError extends Error {}

export class HttpZkevmClient implements ZkevmClient {
  readonly url: string;
  readonly timeoutMs: number;
  readonly attempts: number;

  constructor(url: string, opts: { timeoutMs?: number; attempts?: number } = {}) {
    this.url = url;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.attempts = opts.attempts ?? 3;
  }

  /** Aevum's node (cdk-erigon) refuses JSON-RPC batches over 100 calls (`--rpc.batch.limit`), so larger polls are split. */
  static readonly MAX_BATCH = 100;

  async batch(calls: RpcCall[]): Promise<unknown[]> {
    if (calls.length <= HttpZkevmClient.MAX_BATCH) return this.batchOnce(calls);
    const out: unknown[] = [];
    for (let i = 0; i < calls.length; i += HttpZkevmClient.MAX_BATCH) out.push(...(await this.batchOnce(calls.slice(i, i + HttpZkevmClient.MAX_BATCH))));
    return out;
  }

  private async batchOnce(calls: RpcCall[]): Promise<unknown[]> {
    const body = JSON.stringify(calls.map(([method, params], id) => ({ jsonrpc: "2.0", id, method, params })));
    let last: unknown;
    for (let i = 0; i < this.attempts; i++) {
      try {
        const res = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(this.timeoutMs) });
        if (!res.ok) throw new RpcError(`the RPC answered HTTP ${res.status}`);
        const out = (await res.json()) as { id: number; result?: unknown; error?: { message: string } }[];
        if (!Array.isArray(out)) {
          const msg = (out as { error?: { message?: string } } | null)?.error?.message;
          throw new RpcError(msg ? `the RPC refused the batch: ${msg}` : "the RPC didn't return a batch response");
        }
        out.sort((a, b) => a.id - b.id);
        return out.map((r) => {
          if (r.error) throw new RpcError(`the RPC rejected a call: ${r.error.message}`);
          return r.result;
        });
      } catch (e) {
        last = e;
        if (i < this.attempts - 1) await new Promise((r) => setTimeout(r, 500 * 2 ** i * (0.5 + Math.random() / 2)));
      }
    }
    const why = last instanceof Error ? (last.name === "TimeoutError" ? `no answer within ${this.timeoutMs / 1000} s` : last.message) : String(last);
    throw new RpcError(`Couldn't read finality from ${this.url} (${why}).`);
  }

  async snapshot(blocks: bigint[]): Promise<ZkevmSnapshot> {
    const uniq = [...new Set(blocks)];
    const calls: RpcCall[] = [["zkevm_batchNumber", []], ["zkevm_virtualBatchNumber", []], ["zkevm_verifiedBatchNumber", []]];
    for (const b of uniq) {
      const h = `0x${b.toString(16)}`;
      calls.push(["zkevm_batchNumberByBlockNumber", [h]], ["eth_getBlockByNumber", [h, false]]);
    }
    const r = await this.batch(calls);
    const map = new Map<bigint, { batch: bigint | null; hash: Hex | null }>();
    uniq.forEach((b, i) => {
      const batch = r[3 + 2 * i] as string | null;
      const block = r[4 + 2 * i] as { hash?: Hex } | null;
      map.set(b, { batch: batch ? BigInt(batch) : null, hash: block?.hash ?? null });
    });
    return { trustedBatch: BigInt(r[0] as string), virtualBatch: BigInt(r[1] as string), verifiedBatch: BigInt(r[2] as string), blocks: map };
  }

  async batchTimestamp(batch: bigint): Promise<number | null> {
    const [b] = (await this.batch([["zkevm_getBatchByNumber", [`0x${batch.toString(16)}`, false]]])) as [{ timestamp?: string } | null];
    return b?.timestamp ? Number(BigInt(b.timestamp)) : null;
  }
}

export interface Tracked {
  id: string;
  blockNumber: bigint;
  blockHash: Hex;
  stage: Stage;
  batch: bigint | null;
}

export interface FinalityUpdate {
  id: string;
  /** New stage (unchanged when only the batch number was learned). */
  stage: Stage;
  previous: Stage;
  batch: bigint | null;
  orphaned: boolean;
  stageChanged: boolean;
}

/** Pure transition: what changed for each tracked payment given one snapshot. Stages never go backwards. */
export function applySnapshot(items: Tracked[], s: ZkevmSnapshot): FinalityUpdate[] {
  const out: FinalityUpdate[] = [];
  for (const it of items) {
    const b = s.blocks.get(it.blockNumber);
    if (!b) continue;
    if (b.hash && b.hash.toLowerCase() !== it.blockHash.toLowerCase()) {
      out.push({ id: it.id, stage: it.stage, previous: it.stage, batch: it.batch, orphaned: true, stageChanged: false });
      continue;
    }
    if (b.batch === null) continue;
    const next = stageFor(b.batch, s.virtualBatch, s.verifiedBatch);
    const forward = isForward(it.stage, next);
    if (forward || it.batch !== b.batch) {
      out.push({ id: it.id, stage: forward ? next : it.stage, previous: it.stage, batch: b.batch, orphaned: false, stageChanged: forward });
    }
  }
  return out;
}
