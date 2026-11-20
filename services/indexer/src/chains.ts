/**
 * Chain facts the indexer needs. Mirrors `@aevum-kit/aevum` (packages/aevum/src/chain.ts); a unit test checks the
 * two agree. Kept local so the service runs on plain Node (type stripping) without a TS loader: the kit's sources
 * use extensionless relative imports, which Node's ESM resolver refuses.
 */
import type { Address } from "viem";

/** Largest block range a single eth_getLogs call may cover on Aevum. */
export const MAX_LOG_RANGE = 1000n;

export const AEVUM_CHAIN_ID = 44005;
export const AEVUM_FORK_CHAIN_ID = 440050;
export const ANVIL_CHAIN_ID = 31337;

export const DEFAULT_RPC: Record<number, string> = {
  [AEVUM_CHAIN_ID]: "https://rpc-test.qday.info",
  [AEVUM_FORK_CHAIN_ID]: "http://127.0.0.1:8555",
  [ANVIL_CHAIN_ID]: "http://127.0.0.1:8545",
};

export const EXPLORER = "https://explorer-test.qday.info";

/** ERC-4337 EntryPoint v0.7 (same address on every chain, verified on Aevum). */
export const ENTRYPOINT_V07: Address = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";

export const TUSD8: Address = "0x456569838f1d43009A91ebA4263147Afd7233483";
export const TUSD8_DECIMALS = 6;

export function txUrl(hash: string): string {
  return `${EXPLORER}/tx/${hash}`;
}
