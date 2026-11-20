/**
 * Watchtower configuration. The guardian key is referenced by *path* (keystore + password file, e.g. qm-guardian);
 * both are read inside this process only. A plaintext dev key is accepted on local chains only.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, type Address } from "viem";
import { devKeySigner, loadKeystoreSigner } from "@quartermaster/facilitator";
import { AEVUM_RPC_URL, DEV_CHAIN_IDS } from "@quartermaster/x402-aevum";
import type { WatchtowerToken } from "./app";
import type { GuardianKey } from "./guardian";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(here, "../../..");

export interface WatchtowerConfig {
  rpcUrl: string;
  host: string;
  port: number;
  deploymentsFile: string;
  dbPath?: string;
  threshold: number;
  windowMs: number;
  action: "auto" | "trip-delegation";
  realms: Address[];
  defaultRealm?: Address;
  guardianKeystore?: string;
  guardianPasswordFile?: string;
  guardianDevKey?: `0x${string}`;
  allowAevum: boolean;
  tokens: WatchtowerToken[];
  webhookUrl?: string;
  webhookSecret?: string;
  indexerUrl?: string;
  indexerPollMs: number;
  explorerTx: string;
}

const firstLine = (path: string) => readFileSync(path, "utf8").split(/\r?\n/)[0]!.trim();
const addrs = (s: string | undefined) =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((a) => getAddress(a));

export function readWatchtowerConfig(env: NodeJS.ProcessEnv = process.env): WatchtowerConfig {
  const qm = env.QM_GUARDIAN_QM;
  if (qm && !/^qm-[a-z0-9-]+$/.test(qm)) throw new Error(`QM_GUARDIAN_QM must be a qm-* key name (got ${qm}).`);
  const dev = env.QM_GUARDIAN_DEV_KEY;
  if (dev !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(dev)) throw new Error("QM_GUARDIAN_DEV_KEY must be a 0x-prefixed 32-byte hex key.");
  const tokens: WatchtowerToken[] = [];
  if (env.QM_WATCHTOWER_TOKENS_FILE) for (const t of JSON.parse(readFileSync(env.QM_WATCHTOWER_TOKENS_FILE, "utf8")) as WatchtowerToken[]) tokens.push({ token: String(t.token), source: t.source ?? "*" });
  if (env.QM_WATCHTOWER_TOKEN_FILE) tokens.push({ token: firstLine(env.QM_WATCHTOWER_TOKEN_FILE), source: "*" });
  const realms = addrs(env.QM_WATCHTOWER_REALMS);
  return {
    rpcUrl: env.QM_RPC_URL ?? AEVUM_RPC_URL,
    host: env.QM_WATCHTOWER_HOST ?? "127.0.0.1",
    port: Number(env.QM_WATCHTOWER_PORT ?? 7420),
    deploymentsFile: env.QM_DEPLOYMENTS_FILE ?? resolve(REPO, "deployments/44005.json"),
    dbPath: env.QM_WATCHTOWER_DB,
    threshold: Number(env.QM_WATCHTOWER_THRESHOLD ?? 3),
    windowMs: Number(env.QM_WATCHTOWER_WINDOW_S ?? 600) * 1000,
    action: env.QM_WATCHTOWER_ACTION === "trip-delegation" ? "trip-delegation" : "auto",
    realms,
    defaultRealm: env.QM_WATCHTOWER_DEFAULT_REALM ? getAddress(env.QM_WATCHTOWER_DEFAULT_REALM) : realms.length === 1 ? realms[0] : undefined,
    guardianKeystore: qm ? resolve(REPO, ".secrets/keystores", qm) : env.QM_GUARDIAN_KEYSTORE,
    guardianPasswordFile: qm ? resolve(REPO, ".secrets", `${qm}.pw`) : env.QM_GUARDIAN_PASSWORD_FILE,
    guardianDevKey: dev as `0x${string}` | undefined,
    allowAevum: env.QM_WATCHTOWER_LIVE === "1",
    tokens,
    webhookUrl: env.QM_WATCHTOWER_WEBHOOK_URL,
    webhookSecret: env.QM_WATCHTOWER_WEBHOOK_SECRET_FILE ? firstLine(env.QM_WATCHTOWER_WEBHOOK_SECRET_FILE) : undefined,
    indexerUrl: env.QM_INDEXER_URL,
    indexerPollMs: Number(env.QM_WATCHTOWER_INDEXER_POLL_MS ?? 5000),
    explorerTx: env.QM_EXPLORER_TX ?? "https://explorer-test.qday.info/tx/",
  };
}

/** The guardian key: keystore (+ password file) anywhere, a dev key on local chains only, or none (alert-only). */
export async function loadGuardianKey(cfg: WatchtowerConfig, chainId: number): Promise<GuardianKey | undefined> {
  if (cfg.guardianKeystore) {
    if (!cfg.guardianPasswordFile) throw new Error("The guardian keystore is set but its password file isn't (QM_GUARDIAN_PASSWORD_FILE).");
    return loadKeystoreSigner(cfg.guardianKeystore, cfg.guardianPasswordFile) as Promise<GuardianKey>;
  }
  if (cfg.guardianDevKey) {
    if (!DEV_CHAIN_IDS.includes(chainId)) throw new Error(`QM_GUARDIAN_DEV_KEY is only allowed on local chains (${DEV_CHAIN_IDS.join(", ")}); this RPC is chain ${chainId}.`);
    return devKeySigner(cfg.guardianDevKey) as GuardianKey;
  }
  return undefined;
}
