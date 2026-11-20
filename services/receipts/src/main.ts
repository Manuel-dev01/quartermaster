/** Entry point: `node services/receipts/src/main.ts` (Node ≥ 22.18). Needs the indexer API running. */
import { serve } from "@hono/node-server";
import { createApp } from "./api.ts";
import { loadReceiptsConfig } from "./config.ts";
import { HttpZkevmClient } from "./finality.ts";
import { consoleLogger, ReceiptService } from "./service.ts";
import { loadReceiptSigner } from "./signer.ts";
import { HttpIndexerSource } from "./source.ts";
import { ReceiptsStore } from "./store.ts";

function main() {
  const cfg = loadReceiptsConfig();
  const { account, source } = loadReceiptSigner(cfg.chainId);
  const store = new ReceiptsStore(cfg.dbPath);
  const svc = new ReceiptService(
    store,
    new HttpIndexerSource(cfg.indexerUrl),
    new HttpZkevmClient(cfg.rpcUrl, { timeoutMs: cfg.rpcTimeoutMs }),
    { chainId: cfg.chainId, account, ingestPollMs: cfg.ingestPollMs, finalityPollMs: cfg.finalityPollMs, webhookPollMs: cfg.webhookPollMs },
    consoleLogger,
  );
  const app = createApp(svc, { ...(cfg.adminToken ? { adminToken: cfg.adminToken } : {}), devMode: cfg.devMode });
  const server = serve({ fetch: app.fetch, port: cfg.port, hostname: cfg.host });
  svc.start();
  consoleLogger.info("Receipts service started", {
    chainId: cfg.chainId, api: `http://${cfg.host}:${cfg.port}`, indexer: cfg.indexerUrl, rpc: cfg.rpcUrl, signer: account.address, signerSource: source,
    adminRoutes: cfg.adminToken ? "token" : cfg.devMode ? "open (local chain)" : "off",
  });
  const shutdown = () => {
    svc.stop();
    server.close();
    store.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

try {
  main();
} catch (e) {
  consoleLogger.error("Receipts service failed to start", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
}
