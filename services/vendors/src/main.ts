/** Entrypoint: `pnpm --filter @quartermaster/vendors start`. */
import { serve } from "@hono/node-server";
import { createVendorsApp } from "./app";
import { readConfig } from "./config";

const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ t: new Date().toISOString(), ...e }));

const cfg = readConfig();
const app = createVendorsApp(cfg, { onEvent: (e) => log({ msg: "paywall", ...e }) });
const server = serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port });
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
