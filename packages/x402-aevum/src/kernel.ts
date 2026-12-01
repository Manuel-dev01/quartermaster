/** Kernel v3.1 ERC-1271 signatures (spikes S2/S3): sign Kernel's wrapped hash, prefix the root-validator byte 0x00. */
import { concat, hashTypedData, type Address, type Hex, type LocalAccount } from "viem";
import { KERNEL_V31_DOMAIN } from "./constants";

/** The hash a Kernel v3.1 owner actually signs for `isValidSignature(hash, sig)` on account `kernel`. */
export function kernelV31WrappedHash(hash: Hex, kernel: Address, chainId: number): Hex {
  return hashTypedData({
    domain: { ...KERNEL_V31_DOMAIN, chainId, verifyingContract: kernel },
    types: { Kernel: [{ name: "hash" as const, type: "bytes32" as const }] },
    primaryType: "Kernel",
    message: { hash },
  });
}

/**
 * The same wrapped hash as EIP-712 typed data, for wallets that can't sign raw hashes: `eth_signTypedData_v4` over this
 * gives exactly the signature `owner.sign({hash: kernelV31WrappedHash(...)})` would. Prefix 0x00 (root validator) to get
 * the ERC-1271 signature (`kernelV31Signature`).
 */
export function kernelV31TypedData(hash: Hex, kernel: Address, chainId: number) {
  return {
    domain: { ...KERNEL_V31_DOMAIN, chainId, verifyingContract: kernel },
    types: { Kernel: [{ name: "hash" as const, type: "bytes32" as const }] },
    primaryType: "Kernel" as const,
    message: { hash },
  };
}

/** A Kernel v3.1 ERC-1271 signature from the owner's ECDSA signature over the wrapped hash: 0x00 (root validator) ‖ sig. */
export const kernelV31Signature = (ownerSig: Hex): Hex => concat(["0x00", ownerSig]);

/** An object that can sign a raw 32-byte hash (viem `privateKeyToAccount` accounts can). */
export type RawHashSigner = Pick<LocalAccount, "address" | "sign">;

/** ERC-1271 signature from Kernel v3.1 `kernel` (root ECDSA validator, owner `owner`) over `hash`. */
export async function signAsKernelV31(owner: RawHashSigner, kernel: Address, chainId: number, hash: Hex): Promise<Hex> {
  if (!owner.sign) throw new Error("The Kernel owner account can't sign raw hashes; use a local (private-key) account.");
  const sig = await owner.sign({ hash: kernelV31WrappedHash(hash, kernel, chainId) });
  return concat(["0x00", sig]);
}
