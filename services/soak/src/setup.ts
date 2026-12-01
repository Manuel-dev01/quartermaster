/**
 * Startup: chain context, the root grant, the signer-held keys, and each agent's link (soak lead → agent), signed once
 * by the lead inside the signer and kept in the soak's store so restarts reuse it. Plus the HTTP adapters the runner
 * uses (facilitator, receipts) and the default payer (the SDK's payX402).
 */
import { readFileSync } from "node:fs";
import { createPublicClient, getAddress, http, isAddressEqual, type Hex, type PublicClient } from "viem";
import { createContext, getBudget, linkTerms, payX402, redelegate, type QmContext } from "@quartermaster/sdk";
import { remoteSigner, type RemoteSigner } from "@quartermaster/signer";
import { delegationHash } from "@quartermaster/x402-aevum";
import type { SoakConfig } from "./config";
import { SOAK_DEFAULTS, delegationFromJson, delegationToJson, readRootFile, type RootFile } from "./root";
import type { AgentHandle, ChainPort, FacilitatorPort, Payer, SettlementLookup } from "./runner";
import type { SoakStore } from "./store";

export class NotLiveError extends Error {
  override name = "NotLiveError";
}

export function makeClient(rpcUrl: string): PublicClient {
  // Aevum: HTTPS only (no WebSocket); read the head uncached
  return createPublicClient({ transport: http(rpcUrl, { retryCount: 3, timeout: 30_000 }), cacheTime: 0 }) as PublicClient;
}

export async function makeContext(cfg: SoakConfig, client?: PublicClient): Promise<QmContext> {
  return createContext({ rpcUrl: cfg.rpcUrl, deployments: JSON.parse(readFileSync(cfg.deploymentsFile, "utf8")), client: client ?? makeClient(cfg.rpcUrl) });
}

export interface Prepared {
  ctx: QmContext;
  root: RootFile;
  /** tree mode only */
  lead?: RemoteSigner;
  agents: AgentHandle[];
  /** The daily limit across the run's roots (on-chain ERC20PeriodTransfer), when they have one. */
  period?: { amount: bigint; periodSeconds: bigint; start: bigint };
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function prepare(cfg: SoakConfig, store: SoakStore, o: { ctx?: QmContext; signerFetch?: typeof fetch; log?: (m: string, x?: Record<string, unknown>) => void } = {}): Promise<Prepared> {
  const ctx = o.ctx ?? (await makeContext(cfg));
  if (ctx.chainId === 44005 && !cfg.live)
    throw new NotLiveError("This is Aevum (44005) and the soak spends real testnet funds; set QM_SOAK_LIVE=1 to let it pay.");
  const root = readRootFile(cfg.rootFile);
  if (root.chainId !== ctx.chainId) throw new Error(`The soak root grant was signed for chain ${root.chainId}, but the RPC is chain ${ctx.chainId}. Re-run the bootstrap for this chain.`);
  if (!cfg.signerToken) throw new Error("No signer token: set QM_SOAK_SIGNER_TOKEN_FILE (a token scoped to the soak keys).");
  const so = { fetch: o.signerFetch };
  const signerFor = (name: string) =>
    remoteSigner(cfg.signerUrl, cfg.signerToken!, name, so).catch((e: unknown) => {
      throw new Error(`The signer has no usable "${name}" key (create it with: vault generate ${name}): ${why(e)}`);
    });
  const register = (s: RemoteSigner, d: Parameters<RemoteSigner["registerDelegation"]>[0], what: string) =>
    s.registerDelegation(d).catch((e: unknown) => {
      throw new Error(`The signer wouldn't accept ${what}: ${why(e)}`);
    });
  for (const r of root.roots) {
    const b = await getBudget(ctx, [r]);
    if (!b.spendable) throw new Error(`The soak root grant to ${r.delegate} can't be spent: ${b.blockedBy}.`);
  }
  const periods = root.roots.map((r) => linkTerms(ctx, r).period).filter((p) => p !== undefined);
  const period = periods.length === root.roots.length && periods.length ? { amount: periods.reduce((a, p) => a + p!.amount, 0n), periodSeconds: periods[0]!.periodSeconds, start: periods[0]!.start } : undefined;

  const agents: AgentHandle[] = [];
  if (root.mode === "flat") {
    // treasury → agent directly: each configured agent must be the delegate of one root
    for (const name of cfg.agents) {
      const s = await signerFor(name);
      const r = root.roots.find((d) => isAddressEqual(d.delegate, s.address));
      if (!r) {
        o.log?.("no root grant for this agent; it won't pay", { agent: name, address: s.address });
        continue;
      }
      await register(s, r, `the soak root grant for ${name}`);
      if (!store.getLink(root.hash, name)) store.putLink(root.hash, { agent: name, address: s.address, hash: delegationHash(r), delegation: JSON.stringify(delegationToJson(r)), createdAt: Date.now() });
      agents.push({ name, address: s.address, signer: s, chain: [r], linkHash: delegationHash(r) });
    }
    if (!agents.length) throw new Error("None of the configured soak agents is the delegate of a root grant in the root file; re-run the bootstrap with their addresses.");
    return { ctx, root, agents, period };
  }

  const rootD = root.roots[0]!;
  const lead = await signerFor(cfg.lead);
  if (!isAddressEqual(lead.address, rootD.delegate)) throw new Error(`The root grant's delegate is ${rootD.delegate}, but the signer's "${cfg.lead}" key is ${lead.address}. Re-run the bootstrap with --lead ${lead.address}.`);
  await register(lead, rootD, "the soak root grant");
  const terms = linkTerms(ctx, rootD);
  const rootCap = terms.cap ?? SOAK_DEFAULTS.cap;
  const expiresAt = terms.expiresAt ?? SOAK_DEFAULTS.expiresAt;
  const agentCap = rootCap / BigInt(cfg.agents.length);
  for (const name of cfg.agents) {
    const s = await signerFor(name);
    if (isAddressEqual(s.address, lead.address)) throw new Error(`"${name}" and the lead are the same key.`);
    const saved = store.getLink(root.hash, name);
    let link = saved ? delegationFromJson(JSON.parse(saved.delegation)) : undefined;
    if (link && !isAddressEqual(link.delegate, s.address)) link = undefined; // the key was rotated: sign a new link
    if (!link) {
      link = await redelegate(ctx, { parent: rootD, signer: lead, delegate: s.address, cap: agentCap, expiresAt, realm: root.treasury });
      store.putLink(root.hash, { agent: name, address: s.address, hash: delegationHash(link), delegation: JSON.stringify(delegationToJson(link)), createdAt: Date.now() });
      o.log?.("signed agent link", { agent: name, address: s.address, cap: agentCap.toString() });
    }
    // harmless if the signer already knows it (it signed it); needed if its store was reset
    await s.registerDelegation(link).catch(() => undefined);
    agents.push({ name, address: s.address, signer: s, chain: [link, rootD], linkHash: delegationHash(link) });
  }
  return { ctx, root, lead, agents, period };
}

export function sdkPayer(ctx: QmContext, cfg: SoakConfig, root: RootFile): Payer {
  return (agent, url, o) =>
    payX402(ctx, url, {
      chain: agent.chain,
      signer: o.signer,
      realm: root.treasury,
      payeePolicy: SOAK_DEFAULTS.payeePolicy,
      maxAmount: cfg.limits.maxPrice,
      init: { signal: o.signal },
      pendingRetries: 30,
      pendingDelayMs: 3_000,
    });
}

export function httpFacilitator(base: string, f: typeof fetch = fetch): FacilitatorPort {
  return {
    async settlement(id: string): Promise<SettlementLookup> {
      const r = await f(`${base}/settlements/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(15_000) });
      if (r.status === 404) return { found: false };
      if (!r.ok) return { found: false, error: `HTTP ${r.status}` };
      const v = (await r.json()) as Record<string, unknown>;
      return {
        found: true,
        state: String(v.state),
        transaction: (v.transaction as string | null) ?? null,
        blockNumber: v.blockNumber === null || v.blockNumber === undefined ? null : Number(v.blockNumber),
        finality: (v.finality as string | null) ?? null,
        errorMessage: (v.errorMessage as string | null) ?? null,
        amount: (v.amount as string | null) ?? null,
        updatedAt: (v.updatedAt as string | null) ?? null,
      };
    },
    async health() {
      const r = await f(`${base}/health`, { signal: AbortSignal.timeout(15_000) });
      const v = (await r.json()) as { relayer?: string; relayerGasWei?: string | null };
      if (!v.relayer || v.relayerGasWei === null || v.relayerGasWei === undefined) return undefined;
      return { relayer: getAddress(v.relayer), relayerGasWei: BigInt(v.relayerGasWei) };
    },
  };
}

export function rpcChain(client: PublicClient): ChainPort {
  return {
    async receipt(tx: Hex) {
      const r = await client.getTransactionReceipt({ hash: tx }).catch(() => undefined);
      if (!r) return undefined;
      return { gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, blockNumber: r.blockNumber, status: r.status };
    },
  };
}
