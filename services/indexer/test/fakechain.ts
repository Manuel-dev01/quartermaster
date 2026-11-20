/** In-memory chain implementing ChainSource, with Aevum's 1,000-block getLogs limit and scriptable reorgs. */
import { type Hex, keccak256, toHex } from "viem";
import { MAX_LOG_RANGE } from "../src/chains.ts";
import type { BlockHeader, ChainSource, LogFilter, RawLog, RawReceipt } from "../src/types.ts";

interface FakeBlock extends BlockHeader {
  receipts: RawReceipt[];
}

export class FakeChain implements ChainSource {
  blocks: FakeBlock[] = [];
  getLogsCalls: { from: bigint; to: bigint }[] = [];
  /** Throw this many times on the next calls (to exercise backoff). */
  failNext = 0;
  private salt = "a";

  constructor(length: number, placed: Record<number, RawReceipt[]> = {}) {
    for (let n = 0; n < length; n++) this.push(placed[n] ?? []);
  }

  get head(): bigint {
    return BigInt(this.blocks.length - 1);
  }

  private hashFor(n: number): Hex {
    return keccak256(toHex(`${this.salt}:${n}`));
  }

  /** Appends a block holding copies of these receipts, re-homed to the new block. */
  push(receipts: RawReceipt[] = []): void {
    const n = this.blocks.length;
    const hash = this.hashFor(n);
    const parentHash = n === 0 ? (`0x${"0".repeat(64)}` as Hex) : this.blocks[n - 1]!.hash;
    this.blocks.push({ number: BigInt(n), hash, parentHash, timestamp: 1_795_000_000n + BigInt(n), receipts: receipts.map((r) => this.rehome(r, BigInt(n), hash)) });
  }

  private rehome(r: RawReceipt, number: bigint, hash: Hex): RawReceipt {
    return { ...r, blockNumber: number, blockHash: hash, logs: r.logs.map((l) => ({ ...l, blockNumber: number, blockHash: hash })) };
  }

  /** Replaces every block from `fork` up with new hashes; `placed` decides the new contents (by block number). */
  reorg(fork: number, placed: Record<number, RawReceipt[]> = {}, newLength = this.blocks.length): void {
    this.salt += "'";
    this.blocks = this.blocks.slice(0, fork);
    while (this.blocks.length < newLength) this.push(placed[this.blocks.length] ?? []);
  }

  private maybeFail(): void {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("fetch failed (simulated RPC outage)");
    }
  }

  async getBlockNumber(): Promise<bigint> {
    this.maybeFail();
    return this.head;
  }

  async getHeaders(numbers: bigint[]): Promise<BlockHeader[]> {
    this.maybeFail();
    return numbers.map((n) => {
      const b = this.blocks[Number(n)];
      if (!b) throw new Error(`no block ${n}`);
      return { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp };
    });
  }

  async getLogs(f: LogFilter): Promise<RawLog[]> {
    this.maybeFail();
    if (f.toBlock - f.fromBlock + 1n > MAX_LOG_RANGE) throw new Error("block range too large, max range: 1000");
    this.getLogsCalls.push({ from: f.fromBlock, to: f.toBlock });
    const addrs = (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
    const out: RawLog[] = [];
    for (let n = Number(f.fromBlock); n <= Number(f.toBlock) && n < this.blocks.length; n++) {
      for (const r of this.blocks[n]!.receipts) {
        for (const l of r.logs) {
          if (!addrs.includes(l.address.toLowerCase())) continue;
          const ok = (f.topics ?? []).every((t, i) => {
            if (t === null) return true;
            const have = l.topics[i]?.toLowerCase();
            return Array.isArray(t) ? t.some((x) => x.toLowerCase() === have) : t.toLowerCase() === have;
          });
          if (ok) out.push(l);
        }
      }
    }
    return out;
  }

  async getReceipts(hashes: Hex[]): Promise<RawReceipt[]> {
    this.maybeFail();
    return hashes.map((h) => {
      for (const b of this.blocks) for (const r of b.receipts) if (r.transactionHash.toLowerCase() === h.toLowerCase()) return r;
      throw new Error(`no receipt ${h}`);
    });
  }
}
