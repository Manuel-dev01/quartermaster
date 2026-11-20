/**
 * Read-only end-to-end test against real Aevum (QM_LIVE=1):
 *   indexer (in-process, real RPC, G1 block range) → its HTTP API → receipts ingest → zkevm_* finality.
 * The G1 payments are ~hours old, so they should report "verified". Also prints how far virtual / verified trail the
 * chain right now, as the batch age of each (what a new payment would wait).
 *   QM_LIVE=1 pnpm --filter @quartermaster/receipts exec vitest run test/live.test.ts
 */
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
// The indexer isn't a dependency of this package; the test reaches it by path to run the real pipeline.
import { IndexerStore, Indexer, ViemChainSource, createApi, loadConfig, serveFetch, silentLogger as quietIndexer } from "../../indexer/src/index.ts";
import type { ChainSource } from "../../indexer/src/types.ts";
import { deployments, TREASURY } from "../../indexer/test/fixtures.ts";
import { HttpZkevmClient } from "../src/finality.ts";
import { ReceiptService, receiptView, silentLogger } from "../src/service.ts";
import { devReceiptsKey } from "../src/signer.ts";
import { HttpIndexerSource } from "../src/source.ts";
import { ReceiptsStore } from "../src/store.ts";

const LIVE = process.env.QM_LIVE === "1";

describe.skipIf(!LIVE)("live Aevum receipts (read-only)", () => {
  it("indexes G1, issues receipts over the indexer API and reads their CDK finality", async () => {
    const cfg = loadConfig({ QM_CHAIN_ID: "44005", QM_INDEXER_DB: ":memory:", QM_INDEXER_WATCH: `treasury:acme:${TREASURY}` }, { deployments });
    const real = new ViemChainSource(cfg.rpcUrl);
    const capped: ChainSource = { ...real, getBlockNumber: async () => 3606600n + BigInt(cfg.confirmations), getHeaders: (n) => real.getHeaders(n), getLogs: (f) => real.getLogs(f), getReceipts: (h) => real.getReceipts(h) };
    const istore = new IndexerStore(":memory:");
    const ix = new Indexer(cfg, istore, capped, quietIndexer);
    while (!(await ix.tick()).idle);
    const { server, url } = await serveFetch(createApi({ store: istore, status: () => ix.status(), staleAfterMs: 60_000 }), 0);

    try {
      const zk = new HttpZkevmClient(cfg.rpcUrl, { timeoutMs: 30_000 });
      // A receipt is signed with the dev key here because this is a test: never the production keystore.
      const svc = new ReceiptService(new ReceiptsStore(":memory:"), new HttpIndexerSource(url), zk, { chainId: 44005, account: privateKeyToAccount(devReceiptsKey()) }, silentLogger);
      expect(await svc.ingestOnce()).toBe(2);
      await svc.finalityOnce(); // learns batch + stage in one batched RPC call
      const rows = svc.store.listReceipts({}).map((r) => receiptView(r, 44005));
      for (const r of rows) {
        console.log(`[live] receipt ${r.txHash.slice(0, 10)}… block ${r.blockNumber} batch ${r.batchNumber} → ${r.status} (${r.amountFormatted} tUSD8 to ${r.payee})`);
        expect(r.batchNumber).toBeGreaterThan(545_000);
        expect(["sequenced", "virtual", "verified"]).toContain(r.status);
        expect((await svc.verify(r.id))!.valid).toBe(true);
      }
      expect(rows.every((r) => r.status === "verified")).toBe(true);

      const f = svc.health.finality;
      const [vTs, fTs] = await Promise.all([zk.batchTimestamp(BigInt(f.virtualBatch!)), zk.batchTimestamp(BigInt(f.verifiedBatch!))]);
      const now = Date.now() / 1000;
      console.log(
        `[live] batches now: trusted ${f.trustedBatch}, virtual ${f.virtualBatch} (${Number(f.trustedBatch) - Number(f.virtualBatch)} behind, newest virtual batch is ${vTs ? Math.round(now - vTs) : "?"} s old), ` +
          `verified ${f.verifiedBatch} (${Number(f.trustedBatch) - Number(f.verifiedBatch)} behind, newest verified batch is ${fTs ? Math.round(now - fTs) : "?"} s old)`,
      );
    } finally {
      server.close();
    }
  }, 300_000);
});
