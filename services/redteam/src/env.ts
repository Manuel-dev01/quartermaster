/**
 * The target stack: RPC, facilitator, vendors, deployments, the treasury, and the qm-* signers.
 * A fork (440050) carries the live Aevum (44005) deployment, so both use deployments/44005.json.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, erc20Abi, getAddress, http, parseEther, type Address, type Hex, type PublicClient } from "viem";
import { castSigner, createContext, type DelegateSigner, type QmContext } from "@quartermaster/sdk";
import { AEVUM_CHAIN_ID, AEVUM_FORK_CHAIN_ID, TUSD8 } from "@quartermaster/x402-aevum";
import { castTxSender, impersonatedSender, sendOk, type SenderEnv, type TxSender } from "./tx";
import type { TxRecord } from "./types";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(here, "../../..");

export interface Agents {
  /** Kernel root owner (signs root grants as the treasury, ERC-1271). */
  cfo: DelegateSigner & { sign(a: { hash: Hex }): Promise<Hex> };
  growth: DelegateSigner;
  research: DelegateSigner;
}

export interface Target {
  ctx: QmContext;
  client: PublicClient;
  chainId: number;
  isFork: boolean;
  rpcUrl: string;
  facilitatorUrl: string;
  vendorsUrl: string;
  treasury: Address;
  agents: Agents;
  /** Transaction senders by role. */
  tx: { research: TxSender; growth: TxSender; guardian: TxSender; ops: TxSender };
  senderEnv: SenderEnv;
  vendors: Record<"marketdata" | "webresearch" | "translator" | "shadydata", { agentId: bigint; wallet: Address }>;
  /** Facilitator relayer (erc7710 leaf delegate), from /health. */
  relayer: Address;
  explorer?: string;
}

export interface TargetOptions {
  rpcUrl: string;
  facilitatorUrl: string;
  vendorsUrl: string;
  /** "cast" (keystores; default) or "impersonate" (fork only). */
  senders?: "cast" | "impersonate";
}

export async function loadTarget(o: TargetOptions): Promise<Target> {
  const client = createPublicClient({ transport: http(o.rpcUrl, { retryCount: 3, timeout: 30_000 }) }) as PublicClient;
  const chainId = await client.getChainId();
  if (chainId !== AEVUM_CHAIN_ID && chainId !== AEVUM_FORK_CHAIN_ID) throw new Error(`${o.rpcUrl} is chain ${chainId}, not Aevum (44005) or its fork (440050).`);
  const deployments = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.json"), "utf8")) as Record<string, unknown>;
  const ctx = await createContext({ rpcUrl: o.rpcUrl, deployments, client, chainId });
  const agentsFile = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.agents.json"), "utf8"));
  const v = (k: string) => ({ agentId: BigInt(agentsFile[k].agentId), wallet: getAddress(agentsFile[k].wallet) });
  const treasury = getAddress(JSON.parse(readFileSync(resolve(REPO, "docs/evidence/g1-44005-a.json"), "utf8")).treasury);
  const health = (await fetch(`${o.facilitatorUrl}/health`).then((r) => r.json()).catch(() => null)) as { relayer?: string; network?: string } | null;
  if (!health?.relayer) throw new Error(`The facilitator isn't reachable at ${o.facilitatorUrl}. Start the stack first.`);
  if (health.network !== `eip155:${chainId}`) throw new Error(`The facilitator serves ${health.network}, but the RPC is chain ${chainId}.`);
  const vendorsUp = await fetch(`${o.vendorsUrl}/health`).then((r) => r.ok).catch(() => false);
  if (!vendorsUp) throw new Error(`The vendors service isn't reachable at ${o.vendorsUrl}.`);

  const senderEnv: SenderEnv = { client, chainId, repo: REPO, rpcUrl: o.rpcUrl };
  const mk = (name: string): TxSender => {
    const s = castTxSender(name, senderEnv);
    return o.senders === "impersonate" ? impersonatedSender(s.address, senderEnv) : s;
  };
  return {
    ctx,
    client,
    chainId,
    isFork: chainId === AEVUM_FORK_CHAIN_ID,
    rpcUrl: o.rpcUrl,
    facilitatorUrl: o.facilitatorUrl,
    vendorsUrl: o.vendorsUrl,
    treasury,
    agents: { cfo: castSigner("qm-cfo", REPO), growth: castSigner("qm-agent-growth", REPO), research: castSigner("qm-agent-research", REPO) },
    tx: { research: mk("qm-agent-research"), growth: mk("qm-agent-growth"), guardian: mk("qm-guardian"), ops: mk("qm-ops") },
    senderEnv,
    vendors: { marketdata: v("marketdata"), webresearch: v("webresearch"), translator: v("translator"), shadydata: v("shadydata") },
    relayer: getAddress(health.relayer),
    explorer: chainId === AEVUM_CHAIN_ID ? "https://explorer-test.qday.info/tx/" : undefined,
  };
}

export async function tusdBalance(t: Pick<Target, "client">, who: Address): Promise<bigint> {
  return t.client.readContract({ address: TUSD8.address, abi: erc20Abi, functionName: "balanceOf", args: [who] });
}

// ------------------------------------------------------------------ fork cheats (chain 440050 only)

function assertFork(t: Pick<Target, "chainId">) {
  if (t.chainId !== AEVUM_FORK_CHAIN_ID) throw new Error("Refusing a fork cheat on a chain that isn't the local fork (440050).");
}

export async function forkSetBalance(t: Pick<Target, "client" | "chainId">, who: Address, wei: bigint) {
  assertFork(t);
  await t.client.request({ method: "anvil_setBalance" as never, params: [who, `0x${wei.toString(16)}`] as never });
}

export async function forkMine(t: Pick<Target, "client" | "chainId">) {
  assertFork(t);
  await t.client.request({ method: "evm_mine" as never, params: [] as never });
}

/** Mint tUSD8 to `who` on the fork (scripts/fork-deal.sh). */
export function forkDeal(t: Pick<Target, "chainId" | "rpcUrl">, who: Address, amount: string) {
  assertFork(t);
  execFileSync("bash", ["scripts/fork-deal.sh", who, amount], { cwd: REPO, env: { ...process.env, FORK_RPC: t.rpcUrl }, stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Make sure every role can pay for its txs and the treasury holds enough tUSD8.
 * Fork: anvil cheats. Aevum: report what's missing, and top up gas from qm-ops only when `fundFromOps` is set.
 */
export async function prepare(t: Target, o: { minTreasury: bigint; fundFromOps: boolean }): Promise<{ txs: TxRecord[]; notes: string[] }> {
  const txs: TxRecord[] = [];
  const notes: string[] = [];
  const needs: [TxSender, bigint][] = [
    [t.tx.research, parseEther("0.004")],
    [t.tx.growth, parseEther("0.001")],
    [t.tx.guardian, parseEther("0.001")],
  ];
  for (const [s, min] of needs) {
    const bal = await t.client.getBalance({ address: s.address });
    if (bal >= min) continue;
    if (t.isFork) await forkSetBalance(t, s.address, parseEther("1"));
    else if (o.fundFromOps) txs.push(await sendOk(t.client, t.tx.ops, `gas top-up ${s.label}`, { to: s.address, value: min - bal + parseEther("0.001") }));
    else notes.push(`${s.label} (${s.address}) has ${bal} wei of gas, needs ${min}. Rerun with --fund-gas or send it tQDAY.`);
  }
  const tb = await tusdBalance(t, t.treasury);
  if (tb < o.minTreasury) {
    if (t.isFork) forkDeal(t, t.treasury, "1");
    else notes.push(`The treasury holds ${tb} atomic tUSD8, the suite needs ${o.minTreasury}.`);
  }
  return { txs, notes };
}
