/**
 * Read-only integration test against real Aevum (QM_LIVE=1). Rebuilds the G1 story (docs/evidence/G1-44005.md) by
 * backfilling from the deployment block in deployments/44005.json, then follows the head for a while and reports lag.
 *   QM_LIVE=1 pnpm --filter @quartermaster/indexer exec vitest run test/live.test.ts
 */
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { IndexerStore } from "../src/db.ts";
import { Indexer, silentLogger } from "../src/indexer.ts";
import { ViemChainSource } from "../src/rpc.ts";
import type { ChainSource } from "../src/types.ts";
import { PAY1, PAY2, RESEARCH_LINK, REVOKE, ROOT_HASH, TREASURY, TRIP, deployments } from "./fixtures.ts";

const LIVE = process.env.QM_LIVE === "1";
const G1_END = 3606600n; // after the last G1 tx (revoke root at 3606556)

function capped(src: ChainSource, head: bigint): ChainSource & { calls: number } {
  const w = {
    calls: 0,
    getBlockNumber: async () => head,
    getHeaders: (n: bigint[]) => src.getHeaders(n),
    getLogs: (f: Parameters<ChainSource["getLogs"]>[0]) => {
      w.calls++;
      return src.getLogs(f);
    },
    getReceipts: (h: Parameters<ChainSource["getReceipts"]>[0]) => src.getReceipts(h),
  };
  return w;
}

describe.skipIf(!LIVE)("live Aevum (read-only)", () => {
  const env = { QM_CHAIN_ID: "44005", QM_INDEXER_DB: ":memory:", QM_INDEXER_WATCH: `treasury:acme:${TREASURY}` };

  it("backfills from the deployment block and reconstructs G1", async () => {
    const cfg = loadConfig(env, { deployments });
    expect(cfg.startBlock).toBe(BigInt(deployments.block));
    const src = capped(new ViemChainSource(cfg.rpcUrl), G1_END + BigInt(cfg.confirmations));
    const store = new IndexerStore(":memory:");
    const ix = new Indexer(cfg, store, src, silentLogger);
    const t0 = performance.now();
    while (!(await ix.tick()).idle);
    const secs = (performance.now() - t0) / 1000;
    const blocks = Number(G1_END - cfg.startBlock + 1n);

    const pays = store.db.prepare("SELECT tx_hash, amount, depth, payee FROM payments ORDER BY id").all() as { tx_hash: string; amount: string; depth: number }[];
    expect(pays.map((p) => [p.tx_hash, p.amount, p.depth])).toEqual([
      [PAY1.transactionHash, "10000", 3],
      [PAY2.transactionHash, "5000", 3],
    ]);
    const rev = store.db.prepare("SELECT tx_hash, delegation_hash, kind FROM revocations").all() as { tx_hash: string; delegation_hash: string; kind: string }[];
    expect(rev).toEqual([{ tx_hash: REVOKE.transactionHash, delegation_hash: ROOT_HASH, kind: "disabled" }]);
    const trip = store.db.prepare("SELECT tx_hash, delegation_hash FROM breaker_events WHERE kind = 'DelegationTripped'").all();
    expect(trip).toEqual([{ tx_hash: TRIP.transactionHash, delegation_hash: RESEARCH_LINK }]);
    expect(store.count("userops")).toBe(3); // install executor, appoint guardian, revoke root
    // refused attempts (blocked1–3) reverted, so they emitted nothing
    const blocked = ["0xe4019a6f", "0x67b34e05", "0xe2f8fdca"];
    const all = store.db.prepare("SELECT tx_hash FROM events").all() as { tx_hash: string }[];
    expect(all.some((e) => blocked.some((b) => e.tx_hash.startsWith(b)))).toBe(false);

    console.log(
      `[live] backfill ${blocks} blocks (${cfg.startBlock}…${G1_END}) in ${secs.toFixed(1)} s ` +
        `(${(blocks / secs).toFixed(0)} blocks/s, ${src.calls} eth_getLogs calls); ` +
        `payments ${pays.length}, events ${store.count("events")}, userops ${store.count("userops")}, transfers ${store.count("transfers")}`,
    );
  }, 180_000);

  it("follows the head with low lag", async () => {
    const followS = Number(process.env.QM_LIVE_FOLLOW_S ?? 30);
    const source = new ViemChainSource(loadConfig(env, { deployments }).rpcUrl);
    const head = await source.getBlockNumber();
    const cfg = loadConfig(env, { deployments, startBlock: head - 5n, pollMs: 500 });
    const store = new IndexerStore(":memory:");
    const ix = new Indexer(cfg, store, source, silentLogger);
    const running = ix.run();
    await new Promise((r) => setTimeout(r, followS * 1000));
    ix.stop();
    await running;
    const s = ix.status();
    console.log(`[live] followed ${followS} s with confirmations=${cfg.confirmations}: ${s.lag.n} heads, lag p50 ${s.lag.p50} s, p95 ${s.lag.p95} s, max ${s.lag.max} s; reorgs ${s.reorgs}; failures ${s.consecutiveFailures}`);
    expect(s.lag.n).toBeGreaterThan(0);
    expect(s.lag.p50!).toBeLessThan(10);
  }, 240_000);
});
