/**
 * Soak configuration, all from the environment. Secrets are referenced by path (the signer token file); their contents
 * are read inside this process only and never logged. Amounts are tUSD8 / tQDAY in human units in the environment and
 * atomic units in code.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEther, parseUnits } from "viem";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(here, "../../..");
export const AEVUM_RPC = "https://rpc-test.qday.info";
export const EXPLORER_TX = "https://explorer-test.qday.info/tx/";

export interface Limits {
  /** Stop for good once this many payments have settled. */
  maxCount: number;
  /** Stop for good once settled tUSD8 reaches this (atomic); in-flight payments count as reserved. */
  maxSpend: bigint;
  /** Refuse any vendor price above this (atomic), before signing. */
  maxPrice: bigint;
  /** Stop after this long since the run's first payment. */
  maxHours: number;
  /** Stop after this many failed or refused attempts in the run (something is systematically wrong). */
  maxErrors: number;
  /** Halt an agent after this many refusals in a row (below the watchtower's quarantine threshold of 3). */
  maxRefusalsPerAgent: number;
  /** Stop once the relayer gas this run has used (receipts, plus estimates for payments without one yet) reaches this (wei). */
  maxGasWei: bigint;
  /** Gas per payment assumed until receipts say otherwise (tree ≈ 645k, flat ≈ 555k on the fork). */
  gasEstimate: bigint;
  /** Pause while the facilitator relayer holds less than this (wei), so the judge sandbox keeps its gas. */
  minRelayerWei: bigint;
  /** Pause when this share of the root's on-chain daily limit is used in the current period (0..1). */
  periodHeadroom: number;
}

export interface Schedule {
  /** Mean gap between payment starts, across all agents. */
  meanIntervalMs: number;
  /** ±share of the mean, uniform (0.4 → 60 %..140 % of the mean). */
  jitter: number;
  /** Error backoff: base and ceiling of the exponential pause after consecutive failures. */
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Whole-payment deadline (challenge → settled, including the SDK's retries of the same header while pending). */
  payTimeoutMs: number;
  /** How often to re-check while paused. */
  pauseCheckMs: number;
}

export interface Loops {
  /** Reconcile payments whose outcome isn't known yet (facilitator /settlements/:id). */
  reconcileMs: number;
  /** A payment the facilitator has never heard of is given up after this long (its leaf can't be redeemed by anyone else). */
  reconcileGraceMs: number;
  /** Read gas from receipts. */
  receiptsMs: number;
  /** Sample the relayer's balance. */
  relayerMs: number;
  /** Ask the facilitator for finality (virtual / verified) of settled payments. */
  finalityMs: number;
}

export interface SoakConfig {
  rpcUrl: string;
  deploymentsFile: string;
  /** The soak root grant written by scripts/bootstrap.ts. */
  rootFile: string;
  dbPath: string;
  vendorsUrl: string;
  facilitatorUrl: string;
  /** Paid resource path under the vendors base URL. */
  resource: string;
  signerUrl: string;
  signerToken?: string;
  /** Vault name of the soak lead (the delegate of the root grant). */
  lead: string;
  /** Vault names of the paying agents. */
  agents: string[];
  host: string;
  port: number;
  /** Chain 44005 needs QM_SOAK_LIVE=1: the soak spends real testnet funds. */
  live: boolean;
  limits: Limits;
  schedule: Schedule;
  loops: Loops;
}

const num = (env: NodeJS.ProcessEnv, k: string, d: number) => {
  const v = env[k];
  if (v === undefined || v.trim() === "") return d;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${k} must be a non-negative number (got "${v}").`);
  return n;
};
const str = (env: NodeJS.ProcessEnv, k: string, d: string) => (env[k]?.trim() ? env[k]!.trim() : d);
const firstLine = (p: string) => readFileSync(p, "utf8").split(/\r?\n/)[0]!.trim();

export function readConfig(env: NodeJS.ProcessEnv = process.env): SoakConfig {
  const chainHint = str(env, "QM_CHAIN_ID", "44005");
  const targetCount = num(env, "QM_SOAK_TARGET_COUNT", 1000);
  const targetHours = num(env, "QM_SOAK_TARGET_HOURS", 24);
  if (targetCount <= 0 || targetHours <= 0) throw new Error("QM_SOAK_TARGET_COUNT and QM_SOAK_TARGET_HOURS must be positive.");
  const meanIntervalMs = env.QM_SOAK_INTERVAL_MS ? num(env, "QM_SOAK_INTERVAL_MS", 0) : Math.round((targetHours * 3_600_000) / targetCount);
  const jitter = num(env, "QM_SOAK_JITTER", 0.4);
  if (jitter > 1) throw new Error("QM_SOAK_JITTER is a share of the interval, between 0 and 1.");
  const headroom = num(env, "QM_SOAK_PERIOD_HEADROOM", 0.95);
  if (headroom > 1) throw new Error("QM_SOAK_PERIOD_HEADROOM is a share, between 0 and 1.");
  const agents = str(env, "QM_SOAK_AGENTS", "soak-1,soak-2,soak-3")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!agents.length || agents.length > 8) throw new Error("QM_SOAK_AGENTS names 1 to 8 vault keys.");
  const lead = str(env, "QM_SOAK_LEAD", "soak-lead");
  if (agents.includes(lead)) throw new Error("The soak lead and the paying agents must be different keys.");
  const tokenFile = env.QM_SOAK_SIGNER_TOKEN_FILE?.trim() || env.QM_SIGNER_TOKEN_FILE?.trim();
  const data = resolve(here, "../data");
  return {
    rpcUrl: str(env, "QM_RPC_URL", AEVUM_RPC),
    deploymentsFile: str(env, "QM_DEPLOYMENTS_FILE", resolve(REPO, "deployments/44005.json")),
    rootFile: str(env, "QM_SOAK_ROOT_FILE", resolve(data, `soak-root-${chainHint}.json`)),
    dbPath: str(env, "QM_SOAK_DB", resolve(data, `soak-${chainHint}.sqlite`)),
    vendorsUrl: str(env, "QM_SOAK_VENDORS_URL", str(env, "QM_VENDORS_URL", "http://127.0.0.1:4100")).replace(/\/+$/, ""),
    facilitatorUrl: str(env, "QM_SOAK_FACILITATOR_URL", str(env, "QM_FACILITATOR_URL", "http://127.0.0.1:8402")).replace(/\/+$/, ""),
    resource: str(env, "QM_SOAK_RESOURCE", "/marketdata/tick"),
    signerUrl: str(env, "QM_SIGNER_URL", "http://127.0.0.1:7410").replace(/\/+$/, ""),
    signerToken: env.QM_SOAK_SIGNER_TOKEN?.trim() || (tokenFile ? firstLine(tokenFile) : undefined),
    lead,
    agents,
    host: str(env, "QM_SOAK_HOST", "127.0.0.1"),
    port: num(env, "QM_SOAK_PORT", 4600),
    live: env.QM_SOAK_LIVE === "1",
    limits: {
      maxCount: num(env, "QM_SOAK_MAX_COUNT", 1050),
      maxSpend: parseUnits(str(env, "QM_SOAK_MAX_SPEND", "0.12"), 6),
      maxPrice: parseUnits(str(env, "QM_SOAK_MAX_PRICE", "0.0001"), 6),
      maxHours: num(env, "QM_SOAK_MAX_HOURS", 72),
      maxErrors: num(env, "QM_SOAK_MAX_ERRORS", 150),
      maxRefusalsPerAgent: num(env, "QM_SOAK_MAX_REFUSALS", 2),
      minRelayerWei: parseEther(str(env, "QM_SOAK_MIN_RELAYER", "0.08")),
      maxGasWei: parseEther(str(env, "QM_SOAK_MAX_GAS", "0.7")),
      gasEstimate: BigInt(Math.round(num(env, "QM_SOAK_GAS_ESTIMATE", 700_000))),
      periodHeadroom: headroom,
    },
    schedule: {
      meanIntervalMs,
      jitter,
      backoffBaseMs: num(env, "QM_SOAK_BACKOFF_MS", 30_000),
      backoffMaxMs: num(env, "QM_SOAK_BACKOFF_MAX_MS", 30 * 60_000),
      payTimeoutMs: num(env, "QM_SOAK_PAY_TIMEOUT_MS", 240_000),
      pauseCheckMs: num(env, "QM_SOAK_PAUSE_CHECK_MS", 60_000),
    },
    loops: {
      reconcileMs: num(env, "QM_SOAK_RECONCILE_MS", 30_000),
      reconcileGraceMs: num(env, "QM_SOAK_RECONCILE_GRACE_MS", 10 * 60_000),
      receiptsMs: num(env, "QM_SOAK_RECEIPTS_MS", 20_000),
      relayerMs: num(env, "QM_SOAK_RELAYER_MS", 5 * 60_000),
      finalityMs: num(env, "QM_SOAK_FINALITY_MS", 10 * 60_000),
    },
  };
}

/** What the operator sees at startup: no token, no secrets. */
export function describeConfig(c: SoakConfig) {
  return {
    rpcUrl: c.rpcUrl,
    vendors: `${c.vendorsUrl}${c.resource}`,
    facilitator: c.facilitatorUrl,
    signer: c.signerUrl,
    signerToken: c.signerToken ? "set" : "missing",
    lead: c.lead,
    agents: c.agents,
    rootFile: c.rootFile,
    db: c.dbPath,
    live: c.live,
    meanIntervalS: Math.round(c.schedule.meanIntervalMs / 100) / 10,
    jitter: c.schedule.jitter,
    maxCount: c.limits.maxCount,
    maxSpend: c.limits.maxSpend.toString(),
    maxPrice: c.limits.maxPrice.toString(),
    minRelayerWei: c.limits.minRelayerWei.toString(),
    maxGasWei: c.limits.maxGasWei.toString(),
  };
}
