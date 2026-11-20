import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Address, getAddress, isAddress } from "viem";
import { AEVUM_CHAIN_ID, DEFAULT_RPC, ENTRYPOINT_V07, TUSD8 } from "./chains.ts";
import type { EnforcerName } from "./delegation.ts";

export type WatchRole = "treasury" | "vendor" | "escrow" | "facilitator" | "other" | "discovered";

export interface WatchEntry {
  address: Address;
  role: WatchRole;
  label?: string;
}

/** Shape of deployments/<chainId>.json (written by the deploy script). */
export interface Deployments {
  chainId: number;
  block: number;
  commit?: string;
  KernelDelegationManager: Address;
  BreakerRegistry: Address;
  PurposeTagEnforcer: Address;
  tUSD8?: Address;
  [name: string]: unknown;
}

export interface IndexerConfig {
  chainId: number;
  rpcUrl: string;
  dbPath: string;
  /** First block to index on a fresh database (the deployment block by default). */
  startBlock: bigint;
  /** Index up to head − confirmations. */
  confirmations: number;
  /** How many recent blocks are re-checked for a reorg (and how deep a rollback can go). */
  reorgWindow: number;
  /** Re-check every stored hash in the window once every N ticks (cheap continuity check on the others). */
  deepCheckEvery: number;
  pollMs: number;
  /** Largest range one tick covers (backfill is split into ≤1,000-block getLogs chunks inside it). */
  maxBlocksPerTick: number;
  /** eth_getLogs chunk size (Aevum rejects more than 1,000). */
  logChunk: number;
  /** Parallel eth_getTransactionReceipt calls per chunk. */
  receiptConcurrency: number;
  /** Per-request RPC timeout. */
  rpcTimeoutMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Auto-watch the root delegator of every redeemed chain (its later Transfers/UserOps get indexed). */
  discoverTreasuries: boolean;
  port: number;
  host: string;
  deployments: Deployments;
  contracts: {
    delegationManager: Address;
    breakerRegistry: Address;
    purposeTag: Address;
    entryPoint: Address;
    tokens: Address[];
    /** Every address whose events we index unfiltered (manager, registry, enforcers). */
    ours: Address[];
    enforcers: Record<string, EnforcerName>;
  };
  watch: WatchEntry[];
}

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "../../..");

export function deploymentsPath(chainId: number): string {
  return resolve(REPO_ROOT, "deployments", `${chainId}.json`);
}

export function loadDeployments(path: string): Deployments {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`Couldn't read the deployments file at ${path}: ${e instanceof Error ? e.message : e}`);
  }
  const d = raw as Deployments;
  for (const k of ["KernelDelegationManager", "BreakerRegistry", "PurposeTagEnforcer"] as const) {
    if (typeof d[k] !== "string" || !isAddress(d[k])) throw new Error(`The deployments file ${path} has no valid ${k} address.`);
  }
  if (typeof d.chainId !== "number" || typeof d.block !== "number") throw new Error(`The deployments file ${path} needs numeric chainId and block.`);
  return d;
}

const ROLES: WatchRole[] = ["treasury", "vendor", "escrow", "facilitator", "other", "discovered"];

/**
 * Parses `QM_INDEXER_WATCH`: comma-separated `role:address` or `role:label:address`, e.g.
 * `treasury:acme:0xC193…,vendor:marketdata:0xfd0f…`. A bare address is role `other`.
 */
export function parseWatch(spec: string | undefined): WatchEntry[] {
  if (!spec?.trim()) return [];
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const parts = item.split(":");
      const addr = parts.at(-1)!;
      if (!isAddress(addr)) throw new Error(`QM_INDEXER_WATCH entry "${item}" doesn't end in a valid address.`);
      const role = (parts.length > 1 ? parts[0] : "other") as WatchRole;
      if (!ROLES.includes(role)) throw new Error(`QM_INDEXER_WATCH entry "${item}": role must be one of ${ROLES.join(", ")}.`);
      const label = parts.length > 2 ? parts.slice(1, -1).join(":") : undefined;
      return { address: getAddress(addr), role, ...(label ? { label } : {}) };
    });
}

function int(env: NodeJS.ProcessEnv, key: string, dflt: number, min = 0): number {
  const v = env[key];
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`${key} must be an integer ≥ ${min} (got "${v}").`);
  return n;
}

export function buildContracts(d: Deployments, extraTokens: Address[] = []): IndexerConfig["contracts"] {
  const enforcers: Record<string, EnforcerName> = {};
  const ours: Address[] = [getAddress(d.KernelDelegationManager), getAddress(d.BreakerRegistry)];
  for (const [name, value] of Object.entries(d)) {
    if (name.endsWith("Enforcer") && typeof value === "string" && isAddress(value)) {
      enforcers[getAddress(value).toLowerCase()] = name as EnforcerName;
      ours.push(getAddress(value));
    }
  }
  const tokens = [getAddress(typeof d.tUSD8 === "string" ? d.tUSD8 : TUSD8), ...extraTokens.map((t) => getAddress(t))];
  return {
    delegationManager: getAddress(d.KernelDelegationManager),
    breakerRegistry: getAddress(d.BreakerRegistry),
    purposeTag: getAddress(d.PurposeTagEnforcer),
    entryPoint: ENTRYPOINT_V07,
    tokens: [...new Set(tokens)],
    ours,
    enforcers,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<IndexerConfig> = {}): IndexerConfig {
  const chainId = int(env, "QM_CHAIN_ID", AEVUM_CHAIN_ID, 1);
  const deployments = overrides.deployments ?? loadDeployments(env.QM_DEPLOYMENTS ?? deploymentsPath(chainId));
  if (deployments.chainId !== chainId) {
    throw new Error(`deployments file is for chain ${deployments.chainId}, but QM_CHAIN_ID is ${chainId}.`);
  }
  const rpcUrl = env.QM_RPC_URL ?? DEFAULT_RPC[chainId];
  if (!rpcUrl) throw new Error(`No RPC URL for chain ${chainId}; set QM_RPC_URL.`);
  const logChunk = int(env, "QM_INDEXER_LOG_CHUNK", 1000, 1);
  if (logChunk > 1000) throw new Error("QM_INDEXER_LOG_CHUNK can't exceed 1,000 (Aevum's eth_getLogs limit).");
  const extraTokens = (env.QM_INDEXER_TOKENS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const t of extraTokens) if (!isAddress(t)) throw new Error(`QM_INDEXER_TOKENS has an invalid address: ${t}`);
  const cfg: IndexerConfig = {
    chainId,
    rpcUrl,
    dbPath: env.QM_INDEXER_DB ?? resolve(REPO_ROOT, "services/indexer/data", `indexer-${chainId}.sqlite`),
    startBlock: BigInt(env.QM_INDEXER_START_BLOCK ?? deployments.block),
    confirmations: int(env, "QM_INDEXER_CONFIRMATIONS", 1),
    reorgWindow: int(env, "QM_INDEXER_REORG_WINDOW", 64, 1),
    deepCheckEvery: int(env, "QM_INDEXER_DEEP_CHECK_EVERY", 30, 1),
    pollMs: int(env, "QM_INDEXER_POLL_MS", 1000, 50),
    maxBlocksPerTick: int(env, "QM_INDEXER_MAX_BLOCKS_PER_TICK", 10_000, 1),
    logChunk,
    receiptConcurrency: int(env, "QM_INDEXER_RECEIPT_CONCURRENCY", 16, 1),
    rpcTimeoutMs: int(env, "QM_RPC_TIMEOUT_MS", 20_000, 1000),
    backoffBaseMs: int(env, "QM_INDEXER_BACKOFF_BASE_MS", 1000, 1),
    backoffMaxMs: int(env, "QM_INDEXER_BACKOFF_MAX_MS", 60_000, 1),
    discoverTreasuries: (env.QM_INDEXER_DISCOVER ?? "1") !== "0",
    port: int(env, "QM_INDEXER_PORT", 4400),
    host: env.QM_INDEXER_HOST ?? "127.0.0.1",
    deployments,
    contracts: buildContracts(deployments, extraTokens as Address[]),
    watch: parseWatch(env.QM_INDEXER_WATCH),
    ...overrides,
  };
  return cfg;
}
