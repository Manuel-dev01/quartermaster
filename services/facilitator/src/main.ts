/** Entrypoint: `pnpm --filter @quartermaster/facilitator start`. */
import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { build, readConfig } from "./config";

const log = (e: { level: string; msg: string; [k: string]: unknown }) => {
  const line = JSON.stringify({ t: new Date().toISOString(), ...e }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  (e.level === "error" ? console.error : console.log)(line);
};

async function main() {
  const cfg = readConfig();
  const { facilitator, client, signer } = await build(cfg, log);
  const corsOrigins = (process.env.QM_CORS_ORIGINS ?? "*").split(",").map((o) => o.trim()).filter(Boolean);
  const app = createApp({ facilitator, client, log, corsOrigins });
  const server = serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port });
  log({ level: "info", msg: "facilitator up", url: `http://${cfg.host}:${cfg.port}`, network: facilitator.network, relayer: signer.address, signer: signer.source, methods: facilitator.methods });

  // settlement_pending reconciliation loop: reads receipts/on-chain state; only ever re-broadcasts the identical signed tx.
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await facilitator.reconcilePending();
      if (r.checked) log({ level: "info", msg: "reconciled", ...r });
    } catch (err) {
      log({ level: "warn", msg: "reconcile pass failed", err: String(err) });
    } finally {
      busy = false;
    }
  }, cfg.reconcileIntervalMs);

  const stop = () => {
    clearInterval(timer);
    server.close(() => {
      facilitator.ledger.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  // err messages are plain language and never contain key material
  console.error(JSON.stringify({ level: "error", msg: "facilitator failed to start", err: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
