/**
 * Chain access: one HTTPS client (Aevum has no WebSocket) with Multicall3 batching, so a tree refresh that reads
 * three counters per link costs a handful of RPC round trips, plus the SDK context and the "may we broadcast here"
 * guard (Aevum 44005 needs QM_GATEWAY_LIVE=1).
 */
import { readFileSync } from "node:fs";
import { createPublicClient, http, type PublicClient } from "viem";
import { createContext, type QmContext } from "@quartermaster/sdk";
import { AEVUM_CHAIN_ID } from "@quartermaster/x402-aevum";
import { HttpError } from "./util";

export function makeClient(rpcUrl: string, timeoutMs: number): PublicClient {
  return createPublicClient({
    transport: http(rpcUrl, { retryCount: 2, timeout: timeoutMs }),
    batch: { multicall: { wait: 16, batchSize: 4_096 } },
    // viem caches eth_blockNumber for ~4 s; the gateway reports freshly sequenced txs, so read the head uncached
    cacheTime: 0,
  }) as PublicClient;
}

export async function makeContext(rpcUrl: string, deploymentsFile: string, timeoutMs: number, client?: PublicClient): Promise<QmContext> {
  return createContext({ rpcUrl, deployments: JSON.parse(readFileSync(deploymentsFile, "utf8")), client: client ?? makeClient(rpcUrl, timeoutMs) });
}

/** Throws a plain 403 unless broadcasting on this chain is allowed. */
export function assertCanBroadcast(chainId: number, live: boolean, what: string) {
  if (chainId === AEVUM_CHAIN_ID && !live)
    throw new HttpError(403, `${what} would send a transaction on Aevum (44005), and this gateway isn't allowed to broadcast there (QM_GATEWAY_LIVE isn't set).`);
}
