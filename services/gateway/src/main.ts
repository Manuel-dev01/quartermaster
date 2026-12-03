/** Entrypoint: `pnpm --filter @quartermaster/gateway start` (env in docs/api/gateway.md#configuration). */
import { serve } from "@hono/node-server";
import { buildGateway } from "./build";
import { readGatewayConfig } from "./config";

const log = (e: { level: string; msg: string; [k: string]: unknown }) => {
  const line = JSON.stringify({ t: new Date().toISOString(), svc: "gateway", ...e }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  (e.level === "error" ? console.error : console.log)(line);
};

async function main() {
  const cfg = readGatewayConfig();
  const g = await buildGateway(cfg, { log });
  const server = serve({ fetch: g.app.fetch, hostname: cfg.host, port: cfg.port });
  log({
    level: "info",
    msg: "gateway up",
    url: `http://${cfg.host}:${cfg.port}`,
    chainId: g.ctx.chainId,
    treasury: cfg.treasury,
    live: cfg.live,
    signer: Boolean(cfg.signerUrl && cfg.signerToken),
    admin: cfg.adminTokens.length > 0,
    services: { indexer: cfg.indexerUrl, receipts: cfg.receiptsUrl, watchtower: cfg.watchtowerUrl, facilitator: cfg.facilitatorUrl, vendors: cfg.vendorsUrl },
  });
  const stop = () => {
    g.close();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((e) => {
  console.error(JSON.stringify({ level: "error", svc: "gateway", msg: "gateway failed to start", err: e instanceof Error ? e.message : String(e) }));
  process.exit(1);
});
