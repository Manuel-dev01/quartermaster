/**
 * HTTPS-only chain access (Aevum has no WebSocket). JSON-RPC batching is on, so the headers and receipts a chunk
 * needs go out as a few HTTP requests instead of one per item; at ~1 s per round trip that matters.
 */
import { type Address, type Hex, type PublicClient, createPublicClient, getAddress, http, numberToHex } from "viem";
import { MAX_LOG_RANGE } from "./chains.ts";
import type { BlockHeader, ChainSource, LogFilter, RawLog, RawReceipt } from "./types.ts";

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Exponential backoff with "equal jitter": half fixed, half random, capped. attempt starts at 0. */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number, rand: () => number = Math.random): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.round(exp / 2 + rand() * (exp / 2));
}

export async function withRetry<T>(fn: () => Promise<T>, opts: { attempts?: number; baseMs?: number; maxMs?: number; label?: string } = {}): Promise<T> {
  const { attempts = 4, baseMs = 500, maxMs = 8000 } = opts;
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i < attempts - 1) await sleep(backoffDelay(i, baseMs, maxMs));
    }
  }
  const msg = last instanceof Error ? last.message.split("\n")[0] : String(last);
  throw new Error(`${opts.label ?? "RPC call"} failed after ${attempts} attempts: ${msg}`);
}

/** Splits [from, to] into ranges of at most `step` blocks (default and maximum: Aevum's 1,000). */
export function chunkRanges(from: bigint, to: bigint, step: bigint = MAX_LOG_RANGE): [bigint, bigint][] {
  if (step < 1n || step > MAX_LOG_RANGE) throw new Error(`chunk size must be between 1 and ${MAX_LOG_RANGE}`);
  const out: [bigint, bigint][] = [];
  for (let s = from; s <= to; s += step) out.push([s, s + step - 1n > to ? to : s + step - 1n]);
  return out;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

interface RpcLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  blockHash: Hex;
  transactionHash: Hex;
  transactionIndex: Hex;
  logIndex: Hex;
}

function toRawLog(l: RpcLog): RawLog {
  return {
    address: getAddress(l.address),
    topics: l.topics,
    data: l.data,
    blockNumber: BigInt(l.blockNumber),
    blockHash: l.blockHash,
    transactionHash: l.transactionHash,
    transactionIndex: Number(l.transactionIndex),
    logIndex: Number(l.logIndex),
  };
}

export class ViemChainSource implements ChainSource {
  readonly client: PublicClient;
  private readonly opts: { receiptConcurrency?: number; timeoutMs?: number };

  constructor(rpcUrl: string, opts: { receiptConcurrency?: number; timeoutMs?: number } = {}) {
    this.opts = opts;
    this.client = createPublicClient({
      transport: http(rpcUrl, { batch: { batchSize: 50, wait: 5 }, retryCount: 2, retryDelay: 400, timeout: opts.timeoutMs ?? 20_000 }),
    }) as PublicClient;
  }

  getBlockNumber(): Promise<bigint> {
    return withRetry(() => this.client.getBlockNumber({ cacheTime: 0 }), { label: "eth_blockNumber" });
  }

  async getHeaders(numbers: bigint[]): Promise<BlockHeader[]> {
    const uniq = [...new Set(numbers)];
    return withRetry(
      () =>
        Promise.all(
          uniq.map(async (n) => {
            const b = await this.client.getBlock({ blockNumber: n });
            return { number: b.number!, hash: b.hash!, parentHash: b.parentHash, timestamp: b.timestamp };
          }),
        ),
      { label: "eth_getBlockByNumber" },
    );
  }

  async getLogs(f: LogFilter): Promise<RawLog[]> {
    if (f.toBlock - f.fromBlock + 1n > MAX_LOG_RANGE) throw new Error("getLogs range exceeds 1,000 blocks; chunk it first");
    const logs = await withRetry(
      () =>
        this.client.request({
          method: "eth_getLogs",
          params: [{ fromBlock: numberToHex(f.fromBlock), toBlock: numberToHex(f.toBlock), address: f.address, topics: f.topics ?? [] }],
        } as never) as Promise<RpcLog[]>,
      { label: `eth_getLogs ${f.fromBlock}–${f.toBlock}` },
    );
    return logs.map(toRawLog);
  }

  async getReceipts(hashes: Hex[]): Promise<RawReceipt[]> {
    return mapLimit(hashes, this.opts.receiptConcurrency ?? 16, (hash) =>
      withRetry(async () => {
        const r = await this.client.getTransactionReceipt({ hash });
        return {
          transactionHash: r.transactionHash,
          transactionIndex: r.transactionIndex,
          blockNumber: r.blockNumber,
          blockHash: r.blockHash,
          from: getAddress(r.from),
          to: r.to ? getAddress(r.to) : null,
          status: r.status,
          gasUsed: r.gasUsed,
          logs: r.logs.map((l) => ({
            address: getAddress(l.address),
            topics: l.topics as Hex[],
            data: l.data,
            blockNumber: l.blockNumber,
            blockHash: l.blockHash,
            transactionHash: l.transactionHash,
            transactionIndex: l.transactionIndex,
            logIndex: l.logIndex,
          })),
        } satisfies RawReceipt;
      }, { label: `eth_getTransactionReceipt ${hash.slice(0, 10)}` }),
    );
  }
}
