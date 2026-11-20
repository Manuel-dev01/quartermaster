/**
 * The relayer signer: the only object that ever holds the relayer key. It exposes the address and
 * `signTransaction` and nothing else. The key lives in this closure only; it is never returned, logged,
 * serialised (toJSON / inspect are overridden), or passed to anything but viem's local signer.
 */
import { readFile } from "node:fs/promises";
import { inspect } from "node:util";
import type { Address, LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { decryptKeystore } from "./keystore";

export type RelayerSigner = Pick<LocalAccount, "address" | "signTransaction"> & { readonly source: "keystore" | "dev-key" };

function seal(account: LocalAccount, source: RelayerSigner["source"]): RelayerSigner {
  const address: Address = account.address;
  const signer = {
    address,
    source,
    signTransaction: account.signTransaction.bind(account),
    toJSON: () => ({ address, source }),
    [inspect.custom]: () => `RelayerSigner(${address}, ${source})`,
  };
  return Object.freeze(signer) as unknown as RelayerSigner;
}

/** Decrypt `keystorePath` with the password in `passwordPath` (first line). Neither value is logged. */
export async function loadKeystoreSigner(keystorePath: string, passwordPath: string): Promise<RelayerSigner> {
  const [json, password] = await Promise.all([readFile(keystorePath, "utf8"), readFile(passwordPath)]);
  const firstLine = password.subarray(0, password.includes(10) ? password.indexOf(10) : password.length);
  const clean = firstLine.at(-1) === 13 ? firstLine.subarray(0, -1) : firstLine;
  try {
    const key = await decryptKeystore(json, clean);
    return seal(privateKeyToAccount(key), "keystore");
  } finally {
    password.fill(0);
  }
}

/** Plaintext key, only for local chains (the caller enforces the chain-id check). */
export function devKeySigner(privateKey: `0x${string}`): RelayerSigner {
  return seal(privateKeyToAccount(privateKey), "dev-key");
}
