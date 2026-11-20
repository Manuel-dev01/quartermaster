import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type IndexerConfig, loadConfig } from "../src/config.ts";
import { IndexerStore } from "../src/db.ts";
import { Indexer, silentLogger } from "../src/indexer.ts";
import { backoffDelay, chunkRanges } from "../src/rpc.ts";
import { FakeChain } from "./fakechain.ts";
import { FUND, PAY1, PAY2, REVOKE, TREASURY, TRIP, deployments } from "./fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmpDb(): string {
  const d = mkdtempSync(join(tmpdir(), "qm-indexer-"));
  dirs.push(d);
  return join(d, "idx.sqlite");
}

function cfg(over: Partial<IndexerConfig> = {}): IndexerConfig {
  return loadConfig(
    { QM_CHAIN_ID: "44005", QM_INDEXER_DB: ":memory:", QM_INDEXER_WATCH: `treasury:acme:${TREASURY}`, QM_INDEXER_CONFIRMATIONS: "0" },
    { deployments, startBlock: 1000n, pollMs: 50, backoffBaseMs: 1, backoffMaxMs: 5, ...over },
  );
}

/** G1's story spread over a 3,500-block fake chain. */
const STORY = { 1100: [FUND], 1200: [PAY1], 2100: [TRIP], 2105: [REVOKE], 3000: [PAY2] };

async function drain(ix: Indexer, max = 100): Promise<number> {
  let ticks = 0;
  for (; ticks < max; ticks++) {
    const r = await ix.tick();
    if (r.idle) break;
  }
  return ticks;
}

describe("chunking", () => {
  it("chunkRanges never exceeds 1,000 blocks and covers the range exactly", () => {
    const r = chunkRanges(1000n, 3499n);
    expect(r).toHaveLength(3);
    expect(r[0]).toEqual([1000n, 1999n]);
    expect(r.at(-1)).toEqual([3000n, 3499n]);
    expect(() => chunkRanges(0n, 10n, 1001n)).toThrow(/between 1 and 1000/);
  });

  it("backfill issues only ≤1,000-block getLogs and finds the whole G1 story", async () => {
    const chain = new FakeChain(3500, STORY);
    const store = new IndexerStore(":memory:");
    const ix = new Indexer(cfg(), store, chain, silentLogger);
    await drain(ix);
    expect(chain.getLogsCalls.length).toBeGreaterThan(0);
    for (const c of chain.getLogsCalls) expect(c.to - c.from + 1n).toBeLessThanOrEqual(1000n);
    expect(store.getCursor()!.block).toBe(chain.head);
    expect(store.count("payments")).toBe(2);
    expect(store.count("revocations")).toBe(1);
    expect(store.count("breaker_events")).toBe(1);
    expect(store.count("userops")).toBe(1);
    expect(store.count("transfers")).toBe(3); // funding + two payments
  });

  it("honours a smaller configured chunk and the confirmation depth", async () => {
    const chain = new FakeChain(1600, STORY);
    const store = new IndexerStore(":memory:");
    const ix = new Indexer(cfg({ logChunk: 250, confirmations: 5 }), store, chain, silentLogger);
    await drain(ix);
    for (const c of chain.getLogsCalls) expect(c.to - c.from + 1n).toBeLessThanOrEqual(250n);
    expect(store.getCursor()!.block).toBe(chain.head - 5n);
  });
});

describe("restart and idempotency", () => {
  it("resumes from the persisted cursor after a restart with no duplicates", async () => {
    const path = tmpDb();
    const chain = new FakeChain(3500, STORY);
    let store = new IndexerStore(path);
    const first = new Indexer(cfg({ maxBlocksPerTick: 1500 }), store, chain, silentLogger);
    await first.tick(); // 1000..2499
    expect(store.getCursor()!.block).toBe(2499n);
    expect(store.count("payments")).toBe(1);
    store.close();

    store = new IndexerStore(path);
    const callsBefore = chain.getLogsCalls.length;
    const second = new Indexer(cfg({ maxBlocksPerTick: 1500 }), store, chain, silentLogger);
    await drain(second);
    const resumedFrom = chain.getLogsCalls[callsBefore]!.from;
    expect(resumedFrom).toBe(2500n);
    expect(store.count("payments")).toBe(2);
    store.close();
  });

  it("re-indexing a range already indexed adds nothing", async () => {
    const chain = new FakeChain(3500, STORY);
    const store = new IndexerStore(":memory:");
    const ix = new Indexer(cfg(), store, chain, silentLogger);
    await drain(ix);
    const before = ["payments", "payment_links", "events", "spends", "transfers"].map((t) => store.count(t as never));
    store.setCursor(999n, null);
    await drain(ix);
    expect(["payments", "payment_links", "events", "spends", "transfers"].map((t) => store.count(t as never))).toEqual(before);
  });
});

describe("reorgs", () => {
  it("detects a fork on the next block (continuity) and re-indexes the new branch", async () => {
    const chain = new FakeChain(3010, STORY);
    const store = new IndexerStore(":memory:");
    const ix = new Indexer(cfg({ deepCheckEvery: 1000 }), store, chain, silentLogger);
    await drain(ix);
    expect(store.count("payments")).toBe(2);
    const oldPay2 = store.db.prepare("SELECT block_number FROM payments WHERE amount = '5000'").get() as { block_number: number };
    expect(oldPay2.block_number).toBe(3000);

    // Blocks 2995+ are replaced; PAY2 lands in block 3004 on the new branch, which is also longer.
    chain.reorg(2995, { 3004: [PAY2] }, 3020);
    await drain(ix);
    expect(store.count("reorgs")).toBe(1);
    expect(store.count("payments")).toBe(2);
    const newPay2 = store.db.prepare("SELECT block_number, block_hash FROM payments WHERE amount = '5000'").get() as { block_number: number; block_hash: string };
    expect(newPay2.block_number).toBe(3004);
    expect(newPay2.block_hash).toBe(chain.blocks[3004]!.hash);
    expect(store.getCursor()!.block).toBe(chain.head);
  });

  it("the periodic deep check catches a same-height reorg and drops orphaned rows", async () => {
    const chain = new FakeChain(3010, STORY);
    const store = new IndexerStore(":memory:");
    const ix = new Indexer(cfg({ deepCheckEvery: 1 }), store, chain, silentLogger);
    await drain(ix);
    chain.reorg(2990); // PAY2 (block 3000) disappears; same height, so continuity can't see it
    const r = await ix.tick();
    expect(r.reorg).not.toBeNull();
    expect(r.reorg!.fork).toBeLessThanOrEqual(3000n);
    await drain(ix);
    expect(store.count("payments")).toBe(1);
    expect(store.getCursor()!.hash).toBe(chain.blocks.at(-1)!.hash);
  });
});

describe("backoff", () => {
  it("jittered exponential delay stays within [exp/2, exp] and is capped", () => {
    expect(backoffDelay(0, 1000, 60_000, () => 0)).toBe(500);
    expect(backoffDelay(0, 1000, 60_000, () => 1)).toBe(1000);
    expect(backoffDelay(3, 1000, 60_000, () => 0.5)).toBe(6000);
    expect(backoffDelay(50, 1000, 60_000, () => 1)).toBe(60_000);
  });

  it("run() survives RPC outages and reports them in status", async () => {
    const chain = new FakeChain(1500, STORY);
    chain.failNext = 3;
    const store = new IndexerStore(":memory:");
    const ix = new Indexer(cfg(), store, chain, silentLogger);
    const running = ix.run();
    const deadline = Date.now() + 5000;
    while (store.getCursor()!.block < chain.head && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    ix.stop();
    await running;
    expect(store.getCursor()!.block).toBe(chain.head);
    expect(store.count("payments")).toBe(1);
    const s = ix.status();
    expect(s.consecutiveFailures).toBe(0);
    expect(s.lastError).toBeNull();
  });
});
