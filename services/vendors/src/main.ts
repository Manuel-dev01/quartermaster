/** Entrypoint: `pnpm --filter @quartermaster/vendors start`. */
import { serve } from "@hono/node-server";
import { createVendorsApp } from "./app";
import { readConfig } from "./config";

const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), ...e }));

const cfg = readConfig();
const app = createVendorsApp(cfg, { onEvent: (e) => log({ msg: "paywall", ...e }) });
// An erc7710 PAYMENT-SIGNATURE grows ~2.9 KB per delegation link (3 links ≈ 14 KB, 4 ≈ 17 KB, the facilitator's
// 8-link maximum ≈ 32 KB). Node's default 16 KB header limit would drop 4-link payments, so allow 64 KB.
const MAX_HEADER_BYTES = 64 * 1024;
const server = serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port, serverOptions: { maxHeaderSize: MAX_HEADER_BYTES } });
log({
  msg: "vendors up",
  url: `http://${cfg.host}:${cfg.port}`,
  facilitator: cfg.facilitatorUrl,
  chainId: cfg.chainId,
  vendors: Object.fromEntries(Object.entries(cfg.vendors).map(([k, v]) => [k, { agentId: v.agentId.toString(), payTo: v.wallet }])),
});
const stop = () => server.close(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
