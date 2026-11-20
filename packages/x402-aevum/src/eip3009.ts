/** EIP-3009 `TransferWithAuthorization` typed data for tUSD8 (FiatToken v2.2). */
import { bytesToHex, hashTypedData, type Address, type Hex } from "viem";
import { randomBytes } from "node:crypto";
import type { AssetDescriptor } from "./constants";

export const transferWithAuthorizationTypes = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export interface TransferAuthorization {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
}

export function eip3009Domain(asset: Pick<AssetDescriptor, "address" | "eip712">, chainId: number) {
  return { name: asset.eip712.name, version: asset.eip712.version, chainId, verifyingContract: asset.address } as const;
}

export function transferWithAuthorizationTypedData(asset: Pick<AssetDescriptor, "address" | "eip712">, chainId: number, message: TransferAuthorization) {
  return {
    domain: eip3009Domain(asset, chainId),
    types: transferWithAuthorizationTypes,
    primaryType: "TransferWithAuthorization" as const,
    message,
  };
}

/** The digest FiatToken checks (ECDSA recovery, or `isValidSignature(digest, sig)` for a contract payer). */
export function transferWithAuthorizationDigest(asset: Pick<AssetDescriptor, "address" | "eip712">, chainId: number, message: TransferAuthorization): Hex {
  return hashTypedData(transferWithAuthorizationTypedData(asset, chainId, message));
}

/** A fresh random 32-byte EIP-3009 nonce. It doubles as the payment's idempotency key. */
export function randomNonce(): Hex {
  return bytesToHex(randomBytes(32));
}
