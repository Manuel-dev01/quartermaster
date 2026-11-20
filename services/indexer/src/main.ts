/**
 * Entry point: `node services/indexer/src/main.ts` (Node ≥ 22.18 strips the types natively).
 * Configuration is environment-only; see README.md in this package.
 */
import { createApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import { IndexerStore } from "./db.ts";
import { Indexer, consoleLogger } from "./indexer.ts";
import { ViemChainSource } from "./rpc.ts";
import { serveFetch } from "./server.ts";

async function main() {
  const cfg = loadConfig();
  const store = new IndexerStore(cfg.dbPath);
  const source = new ViemChainSource(cfg.rpcUrl, { receiptConcurrency: cfg.receiptConcurrency, timeoutMs: cfg.rpcTimeoutMs });
  const indexer = new Indexer(cfg, store, source, consoleLogger);
  const api = createApi({ store, status: () => indexer.status(), staleAfterMs: Math.max(30_000, cfg.pollMs * 20) });
  const { server, url } = await serveFetch(api, cfg.port, cfg.host);
  consoleLogger.info("Indexer started", {
    chainId: cfg.chainId,
    rpc: cfg.rpcUrl,
    db: cfg.dbPath,
    api: url,
    from: store.getCursor()?.block.toString(),
    confirmations: cfg.confirmations,
    watched: store.watched().length,
  });
  const shutdown = () => {
    consoleLogger.info("Shutting down");
    indexer.stop();
    server.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  await indexer.run();
  store.close();
}

main().catch((e) => {
  consoleLogger.error("Indexer failed to start", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
