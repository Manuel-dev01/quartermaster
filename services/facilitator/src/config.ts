/** Environment configuration. Secrets are referenced by *path*; their contents are never read here or logged. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, type PublicClient } from "viem";
import {
  AEVUM_CHAIN_ID,
  AEVUM_FORK_CHAIN_ID,
  AEVUM_RPC_URL,
  DEV_CHAIN_IDS,
  Facilitator,
  Ledger,
  parseDeployment,
  zkevmFinality,
  type Deployment,
} from "@quartermaster/x402-aevum";
import { devKeySigner, loadKeystoreSigner, type RelayerSigner } from "./signer";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "../../..");

export interface Config {
  rpcUrl: string;
  host: string;
  port: number;
  dbPath: string;
  deploymentsFile: string;
  keystore?: string;
  passwordFile?: string;
  devKey?: `0x${string}`;
  receiptTimeoutMs: number;
  reconcileIntervalMs: number;
  ratePerMinGlobal: number;
  ratePerMinPayer: number;
  rpcBatch: boolean;
}

const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dev = env.FACILITATOR_DEV_PRIVATE_KEY;
  if (dev !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(dev)) throw new Error("FACILITATOR_DEV_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key.");
  return {
    rpcUrl: env.QM_RPC_URL ?? AEVUM_RPC_URL,
    host: env.QM_HOST ?? "127.0.0.1",
    port: num(env.PORT, 8402),
    dbPath: env.QM_FACILITATOR_DB ?? resolve(here, "../data/facilitator.sqlite"),
    deploymentsFile: env.QM_DEPLOYMENTS_FILE ?? resolve(REPO, "deployments/44005.json"),
    keystore: env.QM_RELAYER_KEYSTORE,
    passwordFile: env.QM_RELAYER_PASSWORD_FILE,
    devKey: dev as `0x${string}` | undefined,
    receiptTimeoutMs: num(env.QM_RECEIPT_TIMEOUT_MS, 20_000),
    reconcileIntervalMs: num(env.QM_RECONCILE_INTERVAL_MS, 15_000),
    ratePerMinGlobal: num(env.QM_RATE_GLOBAL_PER_MIN, 600),
    ratePerMinPayer: num(env.QM_RATE_PAYER_PER_MIN, 60),
    rpcBatch: (env.QM_RPC_BATCH ?? "true") !== "false",
  };
}

export async function loadSigner(cfg: Config, chainId: number): Promise<RelayerSigner> {
  if (cfg.keystore) {
    if (!cfg.passwordFile) throw new Error("QM_RELAYER_KEYSTORE is set but QM_RELAYER_PASSWORD_FILE isn't.");
    return loadKeystoreSigner(cfg.keystore, cfg.passwordFile);
  }
  if (cfg.devKey) {
    if (!DEV_CHAIN_IDS.includes(chainId))
      throw new Error(`FACILITATOR_DEV_PRIVATE_KEY is only allowed on local chains (${DEV_CHAIN_IDS.join(", ")}); this RPC is chain ${chainId}. Use a keystore.`);
    return devKeySigner(cfg.devKey);
  }
  throw new Error("No relayer key: set QM_RELAYER_KEYSTORE + QM_RELAYER_PASSWORD_FILE (or FACILITATOR_DEV_PRIVATE_KEY on a local fork).");
}

export function loadDeploymentFile(path: string, chainId: number): Deployment {
  const dep = parseDeployment(JSON.parse(readFileSync(path, "utf8")));
  // A fork (440050) carries the live Aevum (44005) deployment.
  const ok = dep.chainId === chainId || (chainId === AEVUM_FORK_CHAIN_ID && dep.chainId === AEVUM_CHAIN_ID);
  if (!ok) throw new Error(`${path} is for chain ${dep.chainId}, but the RPC is chain ${chainId}.`);
  return dep;
}

export interface Built {
  cfg: Config;
  client: PublicClient;
  facilitator: Facilitator;
  signer: RelayerSigner;
  deployment: Deployment;
}

/** Wire RPC client, signer, ledger and facilitator from config. */
export async function build(cfg: Config, log?: (e: Record<string, unknown> & { level: string; msg: string }) => void): Promise<Built> {
  // Aevum's node refuses JSON-RPC batches over 100 calls (--rpc.batch.limit); viem's default batch is 1,000.
  const client = createPublicClient({ transport: http(cfg.rpcUrl, { batch: cfg.rpcBatch ? { batchSize: 100 } : false, retryCount: 0, timeout: 15_000 }) }) as PublicClient;
  const chainId = await client.getChainId();
  const deployment = loadDeploymentFile(cfg.deploymentsFile, chainId);
  const signer = await loadSigner(cfg, chainId);
  const dmCode = await client.getCode({ address: deployment.KernelDelegationManager });
  if (!dmCode || dmCode === "0x") log?.({ level: "warn", msg: "DelegationManager has no code on this chain; erc7710 disabled" });
  const facilitator = new Facilitator({
    client,
    relayer: signer,
    chainId,
    ledger: new Ledger(cfg.dbPath),
    delegationManagers: dmCode && dmCode !== "0x" ? [deployment.KernelDelegationManager] : [],
    limitedCallsEnforcer: deployment.LimitedCallsEnforcer,
    finality: zkevmFinality(client),
    receiptTimeoutMs: cfg.receiptTimeoutMs,
    rateLimits: {
      global: { capacity: Math.max(1, Math.ceil(cfg.ratePerMinGlobal / 6)), refillPerSecond: cfg.ratePerMinGlobal / 60 },
      perPayer: { capacity: Math.max(1, Math.ceil(cfg.ratePerMinPayer / 6)), refillPerSecond: cfg.ratePerMinPayer / 60 },
    },
    log,
  });
  return { cfg, client, facilitator, signer, deployment };
}
