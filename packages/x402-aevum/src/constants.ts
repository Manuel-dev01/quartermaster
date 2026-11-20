import type { Address, Hex } from "viem";

/** x402 protocol version this package speaks. */
export const X402_VERSION = 2 as const;

/** Aevum testnet chain id, and the chain id of a local fork of it (`scripts/fork.sh`). */
export const AEVUM_CHAIN_ID = 44005;
export const AEVUM_FORK_CHAIN_ID = 440050;
/** Chain ids where a plaintext dev key may be used by the facilitator (never Aevum itself). */
export const DEV_CHAIN_IDS: readonly number[] = [AEVUM_FORK_CHAIN_ID, 31337];

export const AEVUM_RPC_URL = "https://rpc-test.qday.info";
export const AEVUM_EXPLORER_URL = "https://explorer-test.qday.info";

/** Largest block range one eth_getLogs call may cover on Aevum. */
export const MAX_LOG_RANGE = 1000n;

/** x402 HTTP header names (transports-v2/http.md). */
export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";

/** Asset transfer methods of the EVM `exact` scheme that this package implements. */
export type AssetTransferMethod = "eip3009" | "erc7710";
export const ASSET_TRANSFER_METHODS: readonly AssetTransferMethod[] = ["eip3009", "erc7710"];

/** An ERC-20 that x402 can price in. */
export interface AssetDescriptor {
  address: Address;
  symbol: string;
  decimals: number;
  /** EIP-712 domain name and version (x402 `extra.name` / `extra.version`). */
  eip712: { name: string; version: string };
}

/** tUSD8 on Aevum: Circle FiatToken v2.2 with 6 decimals, EIP-3009 incl. the bytes-signature (ERC-1271) overloads. */
export const TUSD8: AssetDescriptor = {
  address: "0x456569838f1d43009A91ebA4263147Afd7233483",
  symbol: "tUSD8",
  decimals: 6,
  eip712: { name: "tUSD8", version: "2" },
};

/** MetaMask Delegation Framework constants. */
export const ROOT_AUTHORITY: Hex = "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
export const ANY_DELEGATE: Address = "0x0000000000000000000000000000000000000a11";
/** ERC-7579 single-call, default-exec mode (`ModeCode` 0). */
export const SINGLE_DEFAULT_MODE: Hex = `0x${"00".repeat(32)}`;
/** EIP-712 domain of the DelegationManager. */
export const DELEGATION_MANAGER_DOMAIN = { name: "DelegationManager", version: "1" } as const;

/** Kernel v3.1 ERC-1271 wrapper domain (S2/S3). */
export const KERNEL_V31_DOMAIN = { name: "Kernel", version: "0.3.1" } as const;
export const KERNEL_V31_FACTORY: Address = "0xaac5D4240AF87249B3f71BC8E4A2cae074A3E419";
export const KERNEL_ECDSA_VALIDATOR: Address = "0x845ADb2C711129d4f3966735eD98a9F09fC4cE57";

/** ERC-1271 magic value. */
export const ERC1271_MAGIC: Hex = "0x1626ba7e";

export function explorerTxUrl(hash: string, explorer = AEVUM_EXPLORER_URL): string {
  return `${explorer}/tx/${hash}`;
}
