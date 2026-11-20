/**
 * Everything the SDK needs to talk to one Quartermaster deployment: an RPC client, the chain id delegations are
 * signed for, and the contract addresses (from deployments/<chain>.json, which a fork of Aevum shares).
 */
import { createPublicClient, getAddress, http, type Address, type PublicClient } from "viem";
import { AEVUM_CHAIN_ID, AEVUM_FORK_CHAIN_ID, parseDeployment, type Deployment } from "@quartermaster/x402-aevum/browser";

export interface QmContext {
  client: PublicClient;
  chainId: number;
  dep: Deployment;
  identityRegistry: Address;
  verifiedPayeeRegistry: Address;
  breakerRegistry: Address;
  /** Escrow for hired agents, when deployed. */
  engagementEscrow?: Address;
}

export interface ContextInput {
  /** HTTPS JSON-RPC (Aevum has no WebSocket). */
  rpcUrl: string;
  /** Parsed deployments/<chain>.json. */
  deployments: Record<string, unknown>;
  /** Defaults to the RPC's chain id. */
  chainId?: number;
  client?: PublicClient;
}

export async function createContext(i: ContextInput): Promise<QmContext> {
  const client = i.client ?? (createPublicClient({ transport: http(i.rpcUrl, { retryCount: 3, timeout: 30_000 }) }) as PublicClient);
  const chainId = i.chainId ?? (await client.getChainId());
  const dep = parseDeployment(i.deployments);
  const ok = dep.chainId === chainId || (chainId === AEVUM_FORK_CHAIN_ID && dep.chainId === AEVUM_CHAIN_ID);
  if (!ok) throw new Error(`These deployments are for chain ${dep.chainId}, but the RPC is chain ${chainId}.`);
  const need = (k: string) => {
    const v = i.deployments[k];
    if (typeof v !== "string") throw new Error(`deployments has no ${k}; run the Phase 2 deploy (scripts/phase2-registries.sh).`);
    return getAddress(v);
  };
  return {
    client,
    chainId,
    dep,
    identityRegistry: need("ERC8004IdentityRegistry"),
    verifiedPayeeRegistry: need("VerifiedPayeeRegistry"),
    breakerRegistry: getAddress(dep.BreakerRegistry),
    engagementEscrow: typeof i.deployments.EngagementEscrow === "string" ? getAddress(i.deployments.EngagementEscrow) : undefined,
  };
}
