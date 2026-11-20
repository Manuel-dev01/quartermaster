/** Entrypoint: `pnpm --filter @quartermaster/watchtower start`. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { createContext } from "@quartermaster/sdk";
import { zkevmFinality } from "@quartermaster/x402-aevum";
import { AlertStore } from "./alerts";
import { createWatchtowerApp } from "./app";
import { REPO, loadGuardianKey, readWatchtowerConfig } from "./config";
import { Guardian } from "./guardian";
import { Watchtower, pollIndexerOnce } from "./watchtower";

const log = (e: { level: string; msg: string; [k: string]: unknown }) => {
  const line = JSON.stringify({ t: new Date().toISOString(), svc: "watchtower", ...e }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  (e.level === "error" ? console.error : console.log)(line);
};

async function main() {
  const cfg = readWatchtowerConfig();
  if (cfg.tokens.length === 0) throw new Error("Set QM_WATCHTOWER_TOKEN_FILE or QM_WATCHTOWER_TOKENS_FILE (bearer tokens for reporters).");
  const ctx = await createContext({ rpcUrl: cfg.rpcUrl, deployments: JSON.parse(readFileSync(cfg.deploymentsFile, "utf8")) });
  const key = await loadGuardianKey(cfg, ctx.chainId);
  const guardian = key ? new Guardian({ ctx, key, allowAevum: cfg.allowAevum }) : undefined;
  if (!guardian) log({ level: "warn", msg: "no guardian key: alert-only mode (set QM_GUARDIAN_QM=qm-guardian, or QM_GUARDIAN_KEYSTORE + QM_GUARDIAN_PASSWORD_FILE)" });
  for (const r of cfg.realms) {
    if (guardian && !(await guardian.isGuardian(r).catch(() => false))) log({ level: "warn", msg: "this key isn't a guardian of a configured realm; actions there will fail", realm: r, guardian: guardian.address });
  }
  const store = new AlertStore(cfg.dbPath ?? resolve(REPO, `services/watchtower/data/watchtower-${ctx.chainId}.sqlite`));
  const w = new Watchtower({
    store,
    rule: { threshold: cfg.threshold, windowMs: cfg.windowMs },
    guardian,
    realms: cfg.realms,
    defaultRealm: cfg.defaultRealm,
    action: cfg.action,
    dep: ctx.dep,
    webhook: cfg.webhookUrl && cfg.webhookSecret ? { url: cfg.webhookUrl, secret: cfg.webhookSecret, log: (msg, extra) => log({ level: "warn", msg, ...extra }) } : undefined,
    explorerTx: ctx.chainId === 44005 ? cfg.explorerTx : undefined,
    finality: zkevmFinality(ctx.client),
    log,
  });
  const app = createWatchtowerApp(w, { tokens: cfg.tokens, info: () => ({ chainId: ctx.chainId }) });
  const server = serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port });
  log({ level: "info", msg: "watchtower up", url: `http://${cfg.host}:${cfg.port}`, chainId: ctx.chainId, guardian: guardian?.address, realms: cfg.realms, threshold: cfg.threshold, windowSeconds: cfg.windowMs / 1000, live: cfg.allowAevum });

  let timer: ReturnType<typeof setInterval> | undefined;
  if (cfg.indexerUrl) {
    let busy = false;
    timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const n = await pollIndexerOnce(w, cfg.indexerUrl!);
        if (n) log({ level: "info", msg: "breaker events from the indexer", count: n });
      } catch (e) {
        log({ level: "warn", msg: "indexer poll failed", err: e instanceof Error ? e.message : String(e) });
      } finally {
        busy = false;
      }
    }, cfg.indexerPollMs);
  }
  const stop = () => {
    if (timer) clearInterval(timer);
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error(JSON.stringify({ level: "error", svc: "watchtower", msg: "watchtower failed to start", err: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
