/**
 * End to end on the disposable fork stack (`bash scripts/fork-stack.sh up 51`: anvil :8611, facilitator :8451,
 * vendors :4151): a real signer on a temp vault (soak keys generated inside it, a token scoped to them), the soak root
 * signed by qm-cfo through `cast` (keystore by path, never read here) for the Aevum treasury, then the real runner paying
 * MarketData's 0.0001 tUSD8 tick through the vendors and facilitator: once in tree mode (treasury → lead → agent,
 * 3 links) and once in flat mode (treasury → agent, 2 links), to compare gas. Skips with a reason when anything is missing.
 *
 *   SOAK_FORK_COUNT=50 pnpm --filter @quartermaster/soak test:fork
 *
 * Pace: one payment every ~4 s. The facilitator's per-payer limiter (60 calls a minute; /verify and /settle each count,
 * and every soak payment has the treasury as its payer) refuses a faster pace with rate_limited.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicClient, erc20Abi, getAddress, http, type Address, type PublicClient } from "viem";
import { castSigner, createContext, type QmContext } from "@quartermaster/sdk";
import { SignerStore, Vault, budgetFrom, createSignerApp, delegationVerifier, discoverRedeemer } from "@quartermaster/signer";
import { TUSD8 } from "@quartermaster/x402-aevum";
import { REPO, readConfig } from "../../src/config";
import { writeReport } from "../../src/report";
import { SOAK_DEFAULTS, grantSoakRoot, writeRootFile, type SoakMode } from "../../src/root";
import { SoakRunner } from "../../src/runner";
import { httpFacilitator, prepare, rpcChain, sdkPayer } from "../../src/setup";
import type { SoakStats } from "../../src/stats";
import { SoakStore } from "../../src/store";

const FORK_RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8611";
const FAC = (process.env.QM_FACILITATOR_URL ?? "http://127.0.0.1:8451").replace(/\/$/, "");
const VENDORS = (process.env.QM_VENDORS_URL ?? "http://127.0.0.1:4151").replace(/\/$/, "");
const COUNT = Number(process.env.SOAK_FORK_COUNT ?? 50);
const TOKEN = "fork-soak-signer-token-0123456789abcdef";
const AGENTS = ["soak-1", "soak-2", "soak-3"];
const DEPLOYMENTS = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.json"), "utf8")) as Record<string, unknown>;
const TREASURY = getAddress(JSON.parse(readFileSync(resolve(REPO, "docs/evidence/g1-44005-a.json"), "utf8")).treasury as string);
const MARKETDATA = getAddress((JSON.parse(readFileSync(resolve(REPO, "deployments/44005.agents.json"), "utf8")) as { marketdata: { wallet: string } }).marketdata.wallet);
const client = createPublicClient({ transport: http(FORK_RPC, { retryCount: 0 }), cacheTime: 0 }) as PublicClient;

async function unavailable(): Promise<string | undefined> {
  try {
    if ((await client.getChainId()) !== 440050) return "FORK_RPC isn't the local Aevum fork (440050)";
  } catch {
    return `no fork at ${FORK_RPC}`;
  }
  for (const u of [FAC, VENDORS]) if (!(await fetch(`${u}/health`).then((r) => r.ok).catch(() => false))) return `${u} isn't up`;
  if (!existsSync(resolve(REPO, ".secrets/keystores/qm-cfo"))) return "keystore qm-cfo missing";
  return undefined;
}
const skip = await unavailable();
const tusd = (a: Address) => client.readContract({ address: TUSD8.address, abi: erc20Abi, functionName: "balanceOf", args: [a] });

describe.skipIf(skip)(`soak on the fork (${skip ?? `${COUNT} payments per mode`})`, () => {
  let dir: string;
  let ctx: QmContext;
  let vault: Vault;
  let server: ReturnType<typeof serve>;
  let signerUrl: string;
  const results: Record<string, SoakStats> = {};

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "qm-soak-fork-"));
    ctx = await createContext({ rpcUrl: FORK_RPC, deployments: DEPLOYMENTS, client });
    vault = await Vault.open(join(dir, "vault"), Buffer.from("fork-soak-master"), { scryptN: 2 ** 10 });
    for (const n of ["soak-lead", ...AGENTS]) vault.generate(n);
    const relayer = await discoverRedeemer(FAC);
    const app = createSignerApp({
      vault,
      store: new SignerStore(join(dir, "signer.sqlite")),
      env: { dep: ctx.dep, chainId: ctx.chainId, redeemers: relayer ? [relayer] : [] },
      policies: {},
      budgetOf: budgetFrom(ctx),
      verifyDelegation: delegationVerifier(ctx),
      // as in production: a token scoped to the soak keys only
      tokens: [{ token: TOKEN, agents: ["soak-lead", ...AGENTS] }],
    });
    server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => server.once("listening", () => r()));
    signerUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(() => {
    server?.close();
    vault?.close();
  });

  async function runMode(mode: SoakMode) {
    const cfg = readConfig({
      QM_RPC_URL: FORK_RPC,
      QM_CHAIN_ID: "440050",
      QM_SIGNER_URL: signerUrl,
      QM_SOAK_SIGNER_TOKEN: TOKEN,
      QM_SOAK_VENDORS_URL: VENDORS,
      QM_SOAK_FACILITATOR_URL: FAC,
      QM_SOAK_ROOT_FILE: join(dir, `root-${mode}.json`),
      QM_SOAK_DB: join(dir, `soak-${mode}.sqlite`),
      QM_SOAK_MAX_COUNT: String(COUNT),
      QM_SOAK_INTERVAL_MS: "4000",
      QM_SOAK_JITTER: "0.4",
      QM_SOAK_BACKOFF_MS: "2000",
      QM_SOAK_BACKOFF_MAX_MS: "10000",
      QM_SOAK_RECONCILE_MS: "3000",
      QM_SOAK_RECEIPTS_MS: "2000",
      QM_SOAK_RELAYER_MS: "10000",
      QM_SOAK_FINALITY_MS: "600000",
      QM_SOAK_PAUSE_CHECK_MS: "2000",
      QM_SOAK_MAX_ERRORS: "10",
      QM_SOAK_MAX_GAS: "1",
    });
    // bootstrap, exactly as scripts/bootstrap.ts does it: qm-cfo signs through cast
    const owner = castSigner("qm-cfo", REPO);
    const addr = async (n: string) => getAddress(((await (await fetch(`${signerUrl}/agents/${n}`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as { address: string }).address);
    const delegates = mode === "tree" ? [await addr("soak-lead")] : await Promise.all(AGENTS.map(addr));
    const n = BigInt(delegates.length);
    const roots = [];
    for (const delegate of delegates)
      roots.push(await grantSoakRoot(ctx, { treasury: TREASURY, owner, delegate, cap: SOAK_DEFAULTS.cap / n, perDay: SOAK_DEFAULTS.perDay / n, expiresAt: SOAK_DEFAULTS.expiresAt, payeePolicy: SOAK_DEFAULTS.payeePolicy }));
    writeRootFile(cfg.rootFile, ctx, mode, roots);

    const store = new SoakStore(cfg.dbPath);
    const p = await prepare(cfg, store, { ctx });
    expect(p.agents.map((a) => a.chain.length)).toEqual(AGENTS.map(() => (mode === "tree" ? 2 : 1)));
    const runner = new SoakRunner({
      cfg,
      store,
      root: p.root,
      agents: p.agents,
      period: p.period,
      pay: sdkPayer(ctx, cfg, p.root),
      facilitator: httpFacilitator(FAC),
      chain: rpcChain(client),
      chainId: ctx.chainId,
      leadName: cfg.lead,
      log: (level, msg, x) => (level !== "info" || msg !== "settled" ? console.log(`[soak ${mode}] ${level} ${msg} ${JSON.stringify(x ?? {})}`) : undefined),
    });
    const [t0, v0] = await Promise.all([tusd(TREASURY), tusd(MARKETDATA)]);
    const started = Date.now();
    await runner.start();
    const wall = Date.now() - started;
    for (let i = 0; i < 10 && runner.stats().gas.receipts < runner.stats().counts.settled; i++) await runner.receiptsOnce(100);
    const [t1, v1] = await Promise.all([tusd(TREASURY), tusd(MARKETDATA)]);
    const st = runner.stats();
    await runner.close();
    store.close();
    results[mode] = st;
    console.log(`[soak ${mode}] ${JSON.stringify({ wallSeconds: Math.round(wall / 1000), counts: st.counts, latencyMs: st.latencyMs, gas: st.gas, tusd8: st.tusd8 })}`);
    writeReport(st, resolve(REPO, "services/soak/fork-evidence", mode));

    expect(runner.state).toBe("done");
    expect(st.counts).toMatchObject({ attempts: COUNT, settled: COUNT, refused: 0, failed: 0, abandoned: 0, unresolved: 0 });
    expect(t0 - t1).toBe(BigInt(COUNT) * 100n); // the treasury paid exactly the ticks
    expect(v1 - v0).toBe(BigInt(COUNT) * 100n); // to MarketData's registered wallet
    expect(st.gas.receipts).toBe(COUNT);
    expect(st.gas.reverted).toBe(0);
    expect(new Set(st.samples.map((s) => s.tx)).size).toBe(st.samples.length);
    expect(st.agents.every((a) => a.settled > 0)).toBe(true);
    return st;
  }

  it("tree mode (treasury → soak lead → agent → leaf): every payment settles, exact spend, gas from receipts", async () => {
    await runMode("tree");
  }, 1_800_000);

  it("flat mode (treasury → agent → leaf): same, with less gas per payment", async () => {
    const flat = await runMode("flat");
    const tree = results.tree;
    if (tree) {
      console.log(`[soak] gas per payment: tree ${tree.gas.perPayment}, flat ${flat.gas.perPayment} (${Math.round((1 - flat.gas.perPayment! / tree.gas.perPayment!) * 100)} % less)`);
      expect(flat.gas.perPayment!).toBeLessThan(tree.gas.perPayment!);
    }
  }, 1_800_000);
});
