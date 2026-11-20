/**
 * The poller. Each tick:
 *   1. reads the head over HTTPS and targets head − confirmations;
 *   2. every `deepCheckEvery` ticks, re-reads the stored hashes of the last `reorgWindow` blocks and rolls back to the
 *      fork point if any changed;
 *   3. walks the new range in ≤1,000-block chunks. Per chunk: 1–4 eth_getLogs (our contracts unfiltered; tUSD8 and
 *      EntryPoint filtered by topic to watched addresses), then the full receipt of every matching tx, then the headers
 *      it needs. The chunk's first header must link to the stored cursor hash (continuity) and every receipt's block
 *      hash must match its header, or the chunk is dropped and a reorg search runs;
 *   4. decodes the receipts and writes rows + headers + cursor in one SQLite transaction.
 * Failures back off exponentially with jitter. The cursor only moves after a chunk commits, so a crash resumes cleanly.
 */
import { type Address, type Hex, pad } from "viem";
import { TOPIC } from "./abi.ts";
import type { IndexerConfig } from "./config.ts";
import type { IndexerStore } from "./db.ts";
import { decodeReceipts } from "./decode.ts";
import { backoffDelay, chunkRanges, sleep } from "./rpc.ts";
import type { BlockHeader, ChainSource, LogFilter, RawReceipt } from "./types.ts";

export class ReorgDetected extends Error {
  readonly block: bigint;
  constructor(block: bigint, message: string) {
    super(message);
    this.block = block;
  }
}

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export const consoleLogger: Logger = {
  info: (msg, data) => console.log(JSON.stringify({ level: "info", t: new Date().toISOString(), msg, ...data })),
  warn: (msg, data) => console.warn(JSON.stringify({ level: "warn", t: new Date().toISOString(), msg, ...data })),
  error: (msg, data) => console.error(JSON.stringify({ level: "error", t: new Date().toISOString(), msg, ...data })),
};

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export interface TickResult {
  head: bigint;
  target: bigint;
  from: bigint;
  to: bigint;
  idle: boolean;
  payments: number;
  reorg: { fork: bigint; removed: number } | null;
  /** now − timestamp of the last indexed block, if this tick reached the target. */
  lagSeconds: number | null;
}

export interface IndexerStatus {
  chainId: number;
  head: string | null;
  target: string | null;
  cursor: string | null;
  lagBlocks: number | null;
  lagSeconds: number | null;
  lag: { n: number; p50: number | null; p95: number | null; max: number | null };
  lastTickAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  reorgs: number;
  backfilling: boolean;
}

function pct(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

export class Indexer {
  readonly cfg: IndexerConfig;
  readonly store: IndexerStore;
  readonly source: ChainSource;
  readonly log: Logger;
  private ticks = 0;
  private failures = 0;
  private lastError: string | null = null;
  private lastTickAt: number | null = null;
  private lastSuccessAt: number | null = null;
  private head: bigint | null = null;
  private target: bigint | null = null;
  private lastLag: number | null = null;
  private lags: number[] = [];
  private stopped = false;
  private wake: (() => void) | null = null;

  constructor(cfg: IndexerConfig, store: IndexerStore, source: ChainSource, log: Logger = consoleLogger) {
    this.cfg = cfg;
    this.store = store;
    this.source = source;
    this.log = log;
    store.addWatch(cfg.watch);
    if (!store.getCursor()) store.setCursor(cfg.startBlock - 1n, null);
    store.setMeta("chain_id", String(cfg.chainId));
  }

  // ---------------------------------------------------------------- reorgs

  /**
   * Compares every stored header in the reorg window with the chain. On a mismatch, rolls back to just above the
   * highest stored block that still matches (or to the bottom of the window if none does).
   */
  async deepCheck(): Promise<{ fork: bigint; removed: number } | null> {
    const cur = this.store.getCursor();
    if (!cur || cur.hash === null) return null;
    const floor = cur.block - BigInt(this.cfg.reorgWindow) + 1n;
    const stored = this.store.recentBlocks(floor > 0n ? floor : 0n); // newest first
    if (!stored.length) return null;
    const live = new Map((await this.source.getHeaders(stored.map((s) => s.number))).map((h) => [h.number, h.hash.toLowerCase()]));
    if (stored.every((s) => live.get(s.number) === s.hash.toLowerCase())) return null;
    const match = stored.find((s) => live.get(s.number) === s.hash.toLowerCase());
    const fork = match ? match.number + 1n : stored.at(-1)!.number;
    const old = stored.find((s) => s.number >= fork && live.get(s.number) !== s.hash.toLowerCase());
    const removed = this.store.rollback(fork, old?.hash ?? null, old ? ((live.get(old.number) as Hex | undefined) ?? null) : null);
    this.log.warn("Chain reorganised: rolled back indexed data", { fork: fork.toString(), removed });
    return { fork, removed };
  }

  // ---------------------------------------------------------------- one chunk

  private filters(a: bigint, b: bigint): LogFilter[] {
    const c = this.cfg.contracts;
    const fs: LogFilter[] = [{ fromBlock: a, toBlock: b, address: c.ours }];
    const watched = this.store.watched().map((w) => pad(w.address.toLowerCase() as Address));
    if (watched.length) {
      fs.push({ fromBlock: a, toBlock: b, address: c.tokens, topics: [[TOPIC.Transfer, TOPIC.AuthorizationUsed], watched] });
      fs.push({ fromBlock: a, toBlock: b, address: c.tokens, topics: [TOPIC.Transfer, null, watched] });
      fs.push({ fromBlock: a, toBlock: b, address: c.entryPoint, topics: [TOPIC.UserOperationEvent, null, watched] });
    }
    return fs;
  }

  /** Indexes [a, b] and commits it. Returns the new payment count and the header of b. */
  async indexChunk(a: bigint, b: bigint, parentHash: Hex | null): Promise<{ payments: number; tip: BlockHeader }> {
    const logs = (await Promise.all(this.filters(a, b).map((f) => this.source.getLogs(f)))).flat();
    const txOrder = new Map<string, { hash: Hex; block: bigint; idx: number }>();
    for (const l of logs) txOrder.set(l.transactionHash.toLowerCase(), { hash: l.transactionHash, block: l.blockNumber, idx: l.transactionIndex });
    const txs = [...txOrder.values()].sort((x, y) => (x.block === y.block ? x.idx - y.idx : x.block < y.block ? -1 : 1));
    const receipts: RawReceipt[] = txs.length ? await this.source.getReceipts(txs.map((t) => t.hash)) : [];

    const nums = new Set<bigint>([a, b, ...receipts.map((r) => r.blockNumber)]);
    const headers = await this.source.getHeaders([...nums]);
    const byNum = new Map(headers.map((h) => [h.number, h]));
    const first = byNum.get(a);
    const tip = byNum.get(b);
    if (!first || !tip) throw new Error(`RPC didn't return headers for blocks ${a} and ${b}`);
    if (parentHash && first.parentHash.toLowerCase() !== parentHash.toLowerCase()) {
      throw new ReorgDetected(a, `block ${a} doesn't build on the indexed block ${a - 1n}`);
    }
    for (const r of receipts) {
      const h = byNum.get(r.blockNumber);
      if (!h || h.hash.toLowerCase() !== r.blockHash.toLowerCase()) throw new ReorgDetected(r.blockNumber, `receipt ${r.transactionHash} moved blocks while indexing`);
    }
    for (const l of logs) {
      const h = byNum.get(l.blockNumber);
      if (h && h.hash.toLowerCase() !== l.blockHash.toLowerCase()) throw new ReorgDetected(l.blockNumber, `log in block ${l.blockNumber} came from a replaced block`);
    }

    const watched = new Set(this.store.watched().map((w) => w.address.toLowerCase()));
    const decoded = decodeReceipts(receipts, {
      chainId: this.cfg.chainId,
      contracts: this.cfg.contracts,
      watched,
      timestamps: new Map(headers.map((h) => [h.number, h.timestamp])),
    });
    // Only headers of blocks we hold rows for, plus the chunk tip, are kept for reorg checks.
    const keep = headers.filter((h) => h.number === b || receipts.some((r) => r.blockNumber === h.number));
    const payments = this.store.writeChunk(decoded, keep, { block: b, hash: tip.hash });
    if (this.cfg.discoverTreasuries && decoded.realms.length) {
      const added = this.store.discover(decoded.realms, Number(b));
      if (added.length) this.log.info("Watching new treasuries found in redemptions", { addresses: added });
    }
    this.store.pruneBlocks(b - BigInt(this.cfg.reorgWindow) + 1n);
    if (payments) this.log.info("Indexed payments", { count: payments, fromBlock: a.toString(), toBlock: b.toString() });
    return { payments, tip };
  }

  // ---------------------------------------------------------------- tick / loop

  async tick(): Promise<TickResult> {
    this.ticks++;
    this.lastTickAt = Date.now();
    const head = await this.source.getBlockNumber();
    const target = head - BigInt(this.cfg.confirmations);
    this.head = head;
    this.target = target;
    let reorg = this.ticks % this.cfg.deepCheckEvery === 0 ? await this.deepCheck() : null;

    let cur = this.store.getCursor()!;
    const from = cur.block + 1n;
    const empty: TickResult = { head, target, from, to: cur.block, idle: true, payments: 0, reorg, lagSeconds: null };
    if (from > target) {
      this.onSuccess();
      return empty;
    }
    const to = target < from + BigInt(this.cfg.maxBlocksPerTick) - 1n ? target : from + BigInt(this.cfg.maxBlocksPerTick) - 1n;
    let payments = 0;
    let lagSeconds: number | null = null;
    try {
      for (const [a, b] of chunkRanges(from, to, BigInt(this.cfg.logChunk))) {
        const r = await this.indexChunk(a, b, cur.hash);
        payments += r.payments;
        cur = { block: b, hash: r.tip.hash };
        if (b === target) lagSeconds = Date.now() / 1000 - Number(r.tip.timestamp);
      }
    } catch (e) {
      if (!(e instanceof ReorgDetected)) throw e;
      this.log.warn("Possible reorg while indexing; checking recent blocks", { block: e.block.toString(), reason: e.message });
      reorg = (await this.deepCheck()) ?? reorg;
      this.onSuccess();
      return { head, target, from, to: this.store.getCursor()!.block, idle: false, payments, reorg, lagSeconds: null };
    }
    if (lagSeconds !== null) {
      this.lastLag = lagSeconds;
      this.lags.push(lagSeconds);
      if (this.lags.length > 600) this.lags.shift();
    }
    this.onSuccess();
    return { head, target, from, to, idle: false, payments, reorg, lagSeconds };
  }

  private onSuccess(): void {
    this.failures = 0;
    this.lastError = null;
    this.lastSuccessAt = Date.now();
  }

  /** Runs until stop(). Catches up as fast as the RPC allows, then polls every pollMs. */
  async run(): Promise<void> {
    this.stopped = false;
    while (!this.stopped) {
      let delay = this.cfg.pollMs;
      try {
        const r = await this.tick();
        if (!r.idle && r.to < r.target) delay = 0; // still backfilling
      } catch (e) {
        this.failures++;
        this.lastError = e instanceof Error ? e.message.split("\n")[0]! : String(e);
        delay = backoffDelay(this.failures - 1, this.cfg.backoffBaseMs, this.cfg.backoffMaxMs);
        this.log.error("Indexer tick failed; retrying", { attempt: this.failures, retryInMs: delay, error: this.lastError });
      }
      if (delay > 0 && !this.stopped) {
        await Promise.race([sleep(delay), new Promise<void>((r) => (this.wake = r))]);
        this.wake = null;
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
  }

  status(): IndexerStatus {
    const cur = this.store.getCursor();
    const sorted = [...this.lags].sort((a, b) => a - b);
    const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());
    const round = (x: number | null) => (x === null ? null : Math.round(x * 100) / 100);
    return {
      chainId: this.cfg.chainId,
      head: this.head?.toString() ?? null,
      target: this.target?.toString() ?? null,
      cursor: cur?.block.toString() ?? null,
      lagBlocks: this.head !== null && cur ? Number(this.head - cur.block) : null,
      lagSeconds: round(this.lastLag),
      lag: { n: sorted.length, p50: round(pct(sorted, 50)), p95: round(pct(sorted, 95)), max: round(sorted.at(-1) ?? null) },
      lastTickAt: iso(this.lastTickAt),
      lastSuccessAt: iso(this.lastSuccessAt),
      consecutiveFailures: this.failures,
      lastError: this.lastError,
      reorgs: this.store.count("reorgs"),
      backfilling: this.target !== null && cur !== null && cur.block < this.target - 5n,
    };
  }
}
