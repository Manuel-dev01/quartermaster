/** Entrypoint: `pnpm --filter @quartermaster/signer start`. Listens on loopback only. */
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { createSignerApp } from "./app";
import { REPO, budgetFrom, buildContext, delegationVerifier, discoverRedeemer, readSignerConfig } from "./config";
import { watchtowerReporter } from "./reporter";
import { SignerStore } from "./store";
import { Vault } from "./vault";

const log = (e: { level: string; msg: string; [k: string]: unknown }) => {
  const line = JSON.stringify({ t: new Date().toISOString(), svc: "signer", ...e }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  (e.level === "error" ? console.error : console.log)(line);
};

async function main() {
  const cfg = readSignerConfig();
  if (!cfg.masterPasswordFile) throw new Error("Set QM_SIGNER_MASTER_PASSWORD_FILE (path to the vault's master password file).");
  if (cfg.tokens.length === 0) throw new Error("Set QM_SIGNER_TOKEN_FILE or QM_SIGNER_TOKENS_FILE (API bearer tokens).");
  const vault = await Vault.openWithPasswordFile(cfg.vaultDir, cfg.masterPasswordFile);
  const ctx = await buildContext(cfg.rpcUrl, cfg.deploymentsFile);
  const redeemers = [...cfg.redeemers];
  if (cfg.facilitatorUrl) {
    const r = await discoverRedeemer(cfg.facilitatorUrl);
    if (r) redeemers.push(r);
    else log({ level: "warn", msg: "couldn't read the facilitator's relayer; payment leaves are recognised by their Redeemer caveat only", facilitator: cfg.facilitatorUrl });
  }
  const store = new SignerStore(cfg.dbPath ?? resolve(REPO, `services/signer/data/signer-${ctx.chainId}.sqlite`));
  const report =
    cfg.watchtowerUrl && cfg.watchtowerToken
      ? watchtowerReporter({ url: cfg.watchtowerUrl, token: cfg.watchtowerToken, log: (msg, extra) => log({ level: "warn", msg, ...extra }) })
      : undefined;
  if (!report) log({ level: "warn", msg: "no watchtower configured (QM_WATCHTOWER_URL + QM_WATCHTOWER_TOKEN_FILE); refusals are only audited locally" });
  const app = createSignerApp({
    vault,
    store,
    env: { dep: ctx.dep, chainId: ctx.chainId, redeemers },
    policies: cfg.policies,
    budgetOf: budgetFrom(ctx),
    verifyDelegation: delegationVerifier(ctx),
    tokens: cfg.tokens,
    report,
    log,
  });
  const server = serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port });
  log({
    level: "info",
    msg: "signer up",
    url: `http://${cfg.host}:${cfg.port}`,
    chainId: ctx.chainId,
    agents: vault.list().map((a) => ({ name: a.name, address: a.address, kernelOwner: a.kernelOwner })),
    redeemers,
  });
  const stop = () => {
    vault.close();
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  // messages are plain language and never contain key material
  console.error(JSON.stringify({ level: "error", svc: "signer", msg: "signer failed to start", err: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
