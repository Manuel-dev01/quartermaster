/**
 * EIP-712 payment receipt. Anyone can check one with the signer address from GET /health:
 *   recoverTypedDataAddress({ domain: receiptDomain(chainId), types: RECEIPT_TYPES, primaryType: "Receipt", message, signature })
 * A receipt is re-signed whenever its finality stage advances; the latest signature covers the latest stage.
 */
import { type Address, type Hex, type LocalAccount, encodeAbiParameters, keccak256, recoverTypedDataAddress, toHex, zeroHash } from "viem";

export const RECEIPT_DOMAIN_NAME = "Quartermaster Receipts";
export const RECEIPT_DOMAIN_VERSION = "1";

export function receiptDomain(chainId: number) {
  return { name: RECEIPT_DOMAIN_NAME, version: RECEIPT_DOMAIN_VERSION, chainId } as const;
}

export const RECEIPT_TYPES = {
  Receipt: [
    { name: "authorityChain", type: "bytes32[]" }, // delegation hashes, leaf → root (empty for EIP-3009)
    { name: "payer", type: "address" }, // realm: the treasury whose funds moved
    { name: "agent", type: "address" }, // the agent that spent (leaf delegator), or zero
    { name: "payee", type: "address" },
    { name: "amount", type: "uint256" }, // base units of `asset`
    { name: "asset", type: "address" },
    { name: "purpose", type: "bytes32" }, // PurposeTagEnforcer tag, or zero
    { name: "requestHash", type: "bytes32" }, // keccak256 of the x402 resource / request id, or zero
    { name: "txHash", type: "bytes32" },
    { name: "logIndex", type: "uint32" }, // the token Transfer's log index (one tx can hold several payments)
    { name: "blockNumber", type: "uint64" },
    { name: "batchNumber", type: "uint64" }, // CDK batch holding the block (0 if not yet known)
    { name: "finalityStage", type: "uint8" }, // 3 sequenced, 4 virtual, 5 verified (see stages.ts)
    { name: "blockTimestamp", type: "uint64" },
    { name: "issuedAt", type: "uint64" }, // when this signature was made
  ],
} as const;

export interface ReceiptMessage {
  authorityChain: Hex[];
  payer: Address;
  agent: Address;
  payee: Address;
  amount: bigint;
  asset: Address;
  purpose: Hex;
  requestHash: Hex;
  txHash: Hex;
  logIndex: number;
  blockNumber: bigint;
  batchNumber: bigint;
  finalityStage: number;
  blockTimestamp: bigint;
  issuedAt: bigint;
}

/** Stable receipt id: keccak256(abi.encode(chainId, txHash, logIndex)). */
export function receiptId(chainId: number, txHash: Hex, logIndex: number): Hex {
  return keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "bytes32" }, { type: "uint32" }], [BigInt(chainId), txHash, logIndex]));
}

/** requestHash for an x402 request: keccak256 of the resource URL / request id string. */
export function requestHashOf(resource: string | null | undefined): Hex {
  return resource ? keccak256(toHex(resource)) : zeroHash;
}

export function signReceipt(account: LocalAccount, chainId: number, message: ReceiptMessage): Promise<Hex> {
  return account.signTypedData({ domain: receiptDomain(chainId), types: RECEIPT_TYPES, primaryType: "Receipt", message });
}

export function recoverReceiptSigner(chainId: number, message: ReceiptMessage, signature: Hex): Promise<Address> {
  return recoverTypedDataAddress({ domain: receiptDomain(chainId), types: RECEIPT_TYPES, primaryType: "Receipt", message, signature });
}
