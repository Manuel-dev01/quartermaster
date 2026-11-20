/**
 * Signers. The SDK never asks for a private key: anything with an address, a raw-hash `sign` and `signTypedData`
 * works (a viem LocalAccount in tests, the isolated signer service in production, or `castSigner` for scripts).
 */
import { execFileSync } from "node:child_process";
import { getAddress, hashTypedData, type Address, type Hex, type TypedDataDefinition } from "viem";

export interface DelegateSigner {
  address: Address;
  /** Raw-hash signature (no EIP-191 prefix), as viem's LocalAccount.sign. Needed only for Kernel owners. */
  sign?(args: { hash: Hex }): Promise<Hex>;
  signTypedData(td: TypedDataDefinition): Promise<Hex>;
}

/**
 * Backed by Foundry's `cast wallet sign` and the qm-* testnet keystores. The key is decrypted inside the `cast`
 * process only; this process sees addresses and signatures. Paths come from scripts/qm-keys.sh (never contents).
 */
export function castSigner(name: string, repo: string): DelegateSigner & { name: string; sign(args: { hash: Hex }): Promise<Hex> } {
  if (!/^qm-[a-z0-9-]+$/.test(name)) throw new Error(`Not a qm-* testnet key name: ${name}`);
  const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const address = getAddress(run("bash", ["scripts/qm-keys.sh", "--addr", name]));
  const flags = run("bash", ["scripts/qm-keys.sh", name]).split(/\s+/);
  const signHash = async (hash: Hex): Promise<Hex> => {
    try {
      return run("cast", ["wallet", "sign", "--no-hash", hash, ...flags]) as Hex;
    } catch {
      throw new Error(`cast couldn't sign with the ${name} keystore (is Foundry installed and the keystore present?).`);
    }
  };
  return { name, address, sign: ({ hash }) => signHash(hash), signTypedData: (td) => signHash(hashTypedData(td)) };
}
