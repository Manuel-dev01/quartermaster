/**
 * Entrypoint.
 *
 *   pnpm --filter @quartermaster/soak start                 run the soak (and serve /health, /stats)
 *   pnpm --filter @quartermaster/soak report -- [--db <path>] [--root <path>] [--from <url>/stats] [--out-dir <dir>]
 *
 * `start` never exits on a configuration problem: it stays up, answers /health with 503 and the reason, and retries
 * every minute, so a supervisor shows what's wrong instead of a restart loop.
 */
import { resolve } from "node:path";
import { REPO, describeConfig, readConfig, type SoakConfig } from "./config";
import { writeReport } from "./report";
import { readRootFile, type RootFile } from "./root";
import { SoakRunner } from "./runner";
import { createServer } from "./server";
import { NotLiveError, httpFacilitator, makeClient, makeContext, prepare, rpcChain, sdkPayer } from "./setup";
import { computeStats, type SoakStats } from "./stats";
import { SoakStore } from "./store";

const log = (level: "info" | "warn" | "error", msg: string, extra: Record<string, unknown> = {}) => {
  const line = JSON.stringify({ t: new Date().toISOString(), svc: "soak", level, msg, ...extra });
  (level === "error" ? console.error : console.log)(line);
};
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function start(cfg: SoakConfig) {
  log("info", "soak starting", describeConfig(cfg));
  const store = new SoakStore(cfg.dbPath);
  let runner: SoakRunner | undefined;
  let blocked: { state: string; reason: string } | undefined = { state: "starting", reason: "Starting up." };
  let chainId: number | undefined;

  const server = createServer({
    health: () => {
      if (!runner) return { ok: false, state: blocked?.state ?? "starting", reason: blocked?.reason, chainId };
      const settled = runner.snapshot().settled;
      // "stopped" means a guard fired (errors, every agent halted): healthy process, unhealthy soak
      return { ok: runner.state !== "stopped", state: runner.state, reason: runner.stateReason, chainId, settled, target: cfg.limits.maxCount };
    },
    stats: (n) => runner?.stats({ samples: n }),
  });
  server.listen(cfg.port, cfg.host, () => log("info", "soak api up", { url: `http://${cfg.host}:${cfg.port}` }));

  let closing = false;
  const stop = async (sig: string) => {
    if (closing) return;
    closing = true;
    log("info", "stopping", { signal: sig });
    server.close();
    await runner?.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));

  for (;;) {
    try {
      const client = makeClient(cfg.rpcUrl);
      const ctx = await makeContext(cfg, client);
      chainId = ctx.chainId;
      const p = await prepare(cfg, store, { ctx, log: (m, x) => log("info", m, x) });
      runner = new SoakRunner({
        cfg,
        store,
        root: p.root,
        agents: p.agents,
        period: p.period,
        pay: sdkPayer(ctx, cfg, p.root),
        facilitator: httpFacilitator(cfg.facilitatorUrl),
        chain: rpcChain(client),
        chainId: ctx.chainId,
        leadName: cfg.lead,
        log,
      });
      blocked = undefined;
      log("info", "soak ready", { chainId: ctx.chainId, mode: p.root.mode, run: p.root.hash, agents: p.agents.map((a) => ({ name: a.name, address: a.address })) });
      break;
    } catch (e) {
      blocked = { state: e instanceof NotLiveError ? "not-live" : "not-configured", reason: why(e) };
      log("warn", "soak can't start yet; retrying in 60 s", blocked);
      await new Promise((r) => setTimeout(r, 60_000));
    }
  }
  await runner.start();
  log("info", "soak finished scheduling; serving stats until stopped", { state: runner.state, reason: runner.stateReason });
}

async function report(cfg: SoakConfig, argv: string[]) {
  const flag = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const outDir = resolve(flag("out-dir") ?? resolve(REPO, "docs/evidence"));
  let st: SoakStats;
  const from = flag("from");
  if (from) {
    const url = from.includes("/stats") ? from : `${from.replace(/\/+$/, "")}/stats`;
    const r = await fetch(`${url}${url.includes("?") ? "&" : "?"}samples=10`, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`${url} answered HTTP ${r.status}: ${await r.text().catch(() => "")}`);
    st = (await r.json()) as SoakStats;
  } else {
    const root: RootFile = readRootFile(flag("root") ?? cfg.rootFile);
    const store = new SoakStore(flag("db") ?? cfg.dbPath);
    const state = store.getMeta(`state:${root.hash}`);
    const s = state ? (JSON.parse(state) as { state: string; reason: string | null }) : { state: "unknown", reason: null };
    st = computeStats(
      {
        chainId: root.chainId,
        run: root.hash,
        treasury: root.treasury,
        lead: root.mode === "tree" ? { name: cfg.lead, address: root.lead ?? "" } : null,
        mode: root.mode,
        resourceUrl: `${cfg.vendorsUrl}${cfg.resource}`,
        state: s.state,
        ...(s.reason ? { stateReason: s.reason } : {}),
      },
      store.rows(root.hash),
      store.links(root.hash),
      store.relayerSamples(),
      { samples: 10 },
    );
    store.close();
  }
  const out = writeReport(st, outDir);
  console.log(`Settled ${st.counts.settled} (refused ${st.counts.refused}, failed ${st.counts.failed}), p50 ${st.latencyMs.p50} ms, p95 ${st.latencyMs.p95} ms, gas ${st.gas.tqdaySpent} tQDAY, ${st.tusd8.spent} tUSD8.`);
  console.log(`Wrote ${out.md}\n      ${out.json}`);
}

const [cmd, ...rest] = process.argv.slice(2);
const cfg = readConfig();
(cmd === "report" ? report(cfg, rest) : start(cfg)).catch((e) => {
  log("error", "soak failed", { err: why(e) });
  process.exit(1);
});
