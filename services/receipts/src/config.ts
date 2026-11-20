import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEV_CHAIN_IDS } from "./signer.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const DEFAULT_RPC: Record<number, string> = {
  44005: "https://rpc-test.qday.info",
  440050: "http://127.0.0.1:8555",
  31337: "http://127.0.0.1:8545",
};

export interface ReceiptsConfig {
  chainId: number;
  rpcUrl: string;
  indexerUrl: string;
  dbPath: string;
  port: number;
  host: string;
  adminToken?: string;
  devMode: boolean;
  ingestPollMs: number;
  finalityPollMs: number;
  webhookPollMs: number;
  rpcTimeoutMs: number;
}

function int(env: NodeJS.ProcessEnv, key: string, dflt: number, min = 0): number {
  const v = env[key];
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`${key} must be an integer ≥ ${min} (got "${v}").`);
  return n;
}

export function loadReceiptsConfig(env: NodeJS.ProcessEnv = process.env): ReceiptsConfig {
  const chainId = int(env, "QM_CHAIN_ID", 44005, 1);
  const rpcUrl = env.QM_RPC_URL ?? DEFAULT_RPC[chainId];
  if (!rpcUrl) throw new Error(`No RPC URL for chain ${chainId}; set QM_RPC_URL.`);
  const adminToken = env.QM_RECEIPTS_ADMIN_TOKEN || undefined;
  if (adminToken && adminToken.length < 24) throw new Error("QM_RECEIPTS_ADMIN_TOKEN must be at least 24 characters.");
  return {
    chainId,
    rpcUrl,
    indexerUrl: env.QM_INDEXER_URL ?? "http://127.0.0.1:4100",
    dbPath: env.QM_RECEIPTS_DB ?? resolve(REPO_ROOT, "services/receipts/data", `receipts-${chainId}.sqlite`),
    port: int(env, "QM_RECEIPTS_PORT", 4200),
    host: env.QM_RECEIPTS_HOST ?? "127.0.0.1",
    ...(adminToken ? { adminToken } : {}),
    devMode: DEV_CHAIN_IDS.has(chainId),
    ingestPollMs: int(env, "QM_RECEIPTS_INGEST_POLL_MS", 2000, 100),
    finalityPollMs: int(env, "QM_RECEIPTS_FINALITY_POLL_MS", 15_000, 1000),
    webhookPollMs: int(env, "QM_RECEIPTS_WEBHOOK_POLL_MS", 1000, 100),
    rpcTimeoutMs: int(env, "QM_RPC_TIMEOUT_MS", 20_000, 1000),
  };
}
