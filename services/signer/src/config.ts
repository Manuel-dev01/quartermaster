/**
 * Signer configuration. Secrets are referenced by *path* (master password, API tokens); the files are read inside
 * this process only and never logged.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, hashTypedData, isAddressEqual, parseAbi, recoverAddress, type Address } from "viem";
import { createContext, getBudget, type QmContext } from "@quartermaster/sdk";
import { AEVUM_RPC_URL, delegationTypedData, type Delegation } from "@quartermaster/x402-aevum";
import type { AgentPolicy } from "./policy";
import { parseTxPolicy } from "./txpolicy";
import type { TokenGrant } from "./app";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(here, "../../..");
export const DEFAULT_VAULT_DIR = resolve(here, "../vault");

export interface SignerConfig {
  rpcUrl: string;
  host: string;
  port: number;
  deploymentsFile: string;
  vaultDir: string;
  masterPasswordFile?: string;
  dbPath?: string;
  tokens: TokenGrant[];
  policies: Record<string, Partial<AgentPolicy>>;
  redeemers: Address[];
  facilitatorUrl?: string;
  watchtowerUrl?: string;
  watchtowerToken?: string;
}

const firstLine = (path: string) => readFileSync(path, "utf8").split(/\r?\n/)[0]!.trim();

export function parsePolicies(raw: Record<string, Record<string, unknown>>, deployments: Record<string, unknown> = {}): Record<string, Partial<AgentPolicy>> {
  const out: Record<string, Partial<AgentPolicy>> = {};
  for (const [name, p] of Object.entries(raw)) {
    const q: Partial<AgentPolicy> = {};
    if (p.tx !== undefined) q.tx = parseTxPolicy(p.tx, deployments);
    if (p.perPaymentLimit !== undefined) q.perPaymentLimit = BigInt(String(p.perPaymentLimit));
    if (p.maxRedelegationCap !== undefined) q.maxRedelegationCap = BigInt(String(p.maxRedelegationCap));
    if (p.allowRedelegation !== undefined) q.allowRedelegation = Boolean(p.allowRedelegation);
    if (p.ratePerMinute !== undefined) q.ratePerMinute = Number(p.ratePerMinute);
    if (p.burst !== undefined) q.burst = Number(p.burst);
    out[name] = q;
  }
  return out;
}

/**
 * Policies from QM_SIGNER_POLICIES_FILE (JSON per agent), plus QM_SIGNER_TX_KEYS="guardian:guardian,ops:ops"
 * (agent:preset) to give operational keys a transaction policy without a file. A file entry wins.
 */
export function readPolicies(env: NodeJS.ProcessEnv, deploymentsFile: string): Record<string, Partial<AgentPolicy>> {
  const needDeps = Boolean(env.QM_SIGNER_POLICIES_FILE || env.QM_SIGNER_TX_KEYS);
  const deployments = needDeps ? (JSON.parse(readFileSync(deploymentsFile, "utf8")) as Record<string, unknown>) : {};
  const out: Record<string, Partial<AgentPolicy>> = {};
  for (const pair of (env.QM_SIGNER_TX_KEYS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [agent, preset] = pair.split(":");
    if (!agent || !preset) throw new Error(`QM_SIGNER_TX_KEYS entries look like agent:preset (got "${pair}").`);
    out[agent] = { ...(out[agent] ?? {}), tx: parseTxPolicy(preset, deployments) };
  }
  if (env.QM_SIGNER_POLICIES_FILE) {
    const file = parsePolicies(JSON.parse(readFileSync(env.QM_SIGNER_POLICIES_FILE, "utf8")), deployments);
    for (const [k, v] of Object.entries(file)) out[k] = { ...(out[k] ?? {}), ...v };
  }
  return out;
}

export function readSignerConfig(env: NodeJS.ProcessEnv = process.env): SignerConfig {
  const host = env.QM_SIGNER_HOST ?? "127.0.0.1";
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) throw new Error("The signer only listens on loopback (QM_SIGNER_HOST must be 127.0.0.1, ::1 or localhost).");
  const tokens: TokenGrant[] = [];
  if (env.QM_SIGNER_TOKENS_FILE) {
    const list = JSON.parse(readFileSync(env.QM_SIGNER_TOKENS_FILE, "utf8")) as TokenGrant[];
    for (const t of list) tokens.push({ token: String(t.token), agents: t.agents === "*" ? "*" : t.agents.map(String) });
  }
  if (env.QM_SIGNER_TOKEN_FILE) tokens.push({ token: firstLine(env.QM_SIGNER_TOKEN_FILE), agents: "*" });
  const deploymentsFile = env.QM_DEPLOYMENTS_FILE ?? resolve(REPO, "deployments/44005.json");
  return {
    rpcUrl: env.QM_RPC_URL ?? AEVUM_RPC_URL,
    host,
    port: Number(env.QM_SIGNER_PORT ?? 7410),
    deploymentsFile,
    vaultDir: env.QM_SIGNER_VAULT_DIR ?? DEFAULT_VAULT_DIR,
    masterPasswordFile: env.QM_SIGNER_MASTER_PASSWORD_FILE,
    dbPath: env.QM_SIGNER_DB,
    tokens,
    policies: readPolicies(env, deploymentsFile),
    redeemers: (env.QM_SIGNER_REDEEMERS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((a) => getAddress(a)),
    facilitatorUrl: env.QM_FACILITATOR_URL,
    watchtowerUrl: env.QM_WATCHTOWER_URL,
    watchtowerToken: env.QM_WATCHTOWER_TOKEN_FILE ? firstLine(env.QM_WATCHTOWER_TOKEN_FILE) : undefined,
  };
}

export async function buildContext(rpcUrl: string, deploymentsFile: string): Promise<QmContext> {
  return createContext({ rpcUrl, deployments: JSON.parse(readFileSync(deploymentsFile, "utf8")) });
}

const erc1271Abi = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);
const ERC1271_MAGIC = "0x1626ba7e";

/** EOA delegators: ECDSA recovery. Contract delegators (the Kernel treasury): ERC-1271 `isValidSignature`. */
export function delegationVerifier(ctx: QmContext) {
  return async (d: Delegation): Promise<boolean> => {
    const digest = hashTypedData(delegationTypedData(d, ctx.chainId, ctx.dep.KernelDelegationManager));
    const code = await ctx.client.getCode({ address: d.delegator });
    if (code && code !== "0x") {
      try {
        const r = await ctx.client.readContract({ address: d.delegator, abi: erc1271Abi, functionName: "isValidSignature", args: [digest, d.signature] });
        return r.toLowerCase() === ERC1271_MAGIC;
      } catch {
        return false;
      }
    }
    try {
      return isAddressEqual(await recoverAddress({ hash: digest, signature: d.signature }), d.delegator);
    } catch {
      return false;
    }
  };
}

export const budgetFrom = (ctx: QmContext) => (chain: Delegation[]) => getBudget(ctx, chain);

/** The facilitator's relayer (its /health), so payment leaves to it are recognised. */
export async function discoverRedeemer(facilitatorUrl: string): Promise<Address | undefined> {
  try {
    const h = (await (await fetch(`${facilitatorUrl.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(5_000) })).json()) as { relayer?: string };
    return h.relayer ? getAddress(h.relayer) : undefined;
  } catch {
    return undefined;
  }
}

