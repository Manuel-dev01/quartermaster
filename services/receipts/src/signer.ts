/**
 * The receipts signer. Production: QM_RECEIPTS_KEYSTORE (V3 keystore path) + QM_RECEIPTS_PASSWORD_FILE, decrypted in
 * this process; the key lives only inside the viem LocalAccount closure and is never logged or returned by the API.
 * Local chains (440050 fork, 31337 anvil) fall back to a throwaway key generated in this process (no key in source).
 */
import { readFileSync } from "node:fs";
import type { LocalAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { KeystoreError, decryptKeystore } from "./keystore.ts";

/** Generated once per process for local chains; receipts signed with it don't verify across restarts. */
let devKey: `0x${string}` | undefined;
export function devReceiptsKey(): `0x${string}` {
  devKey ??= generatePrivateKey();
  return devKey;
}
export const DEV_CHAIN_IDS = new Set([440050, 31337]);

export interface SignerEnv {
  QM_RECEIPTS_KEYSTORE?: string;
  QM_RECEIPTS_PASSWORD_FILE?: string;
}

export function loadReceiptSigner(chainId: number, env: SignerEnv = process.env): { account: LocalAccount; source: "keystore" | "dev-key" } {
  const path = env.QM_RECEIPTS_KEYSTORE;
  if (path) {
    const pwFile = env.QM_RECEIPTS_PASSWORD_FILE;
    if (!pwFile) throw new Error("QM_RECEIPTS_KEYSTORE is set but QM_RECEIPTS_PASSWORD_FILE isn't; the signer needs both.");
    let json: string;
    let password: string;
    try {
      json = readFileSync(path, "utf8");
    } catch {
      throw new Error(`Couldn't read the receipts keystore at ${path}.`);
    }
    try {
      password = readFileSync(pwFile, "utf8").replace(/\r?\n$/, "");
    } catch {
      throw new Error("Couldn't read the receipts keystore password file.");
    }
    try {
      return { account: privateKeyToAccount(decryptKeystore(json, password)), source: "keystore" };
    } catch (e) {
      throw new Error(`Couldn't unlock the receipts keystore: ${e instanceof KeystoreError ? e.message : "unexpected error"}`);
    }
  }
  if (DEV_CHAIN_IDS.has(chainId)) return { account: privateKeyToAccount(devReceiptsKey()), source: "dev-key" };
  throw new Error(`Chain ${chainId} needs a real receipts key: set QM_RECEIPTS_KEYSTORE and QM_RECEIPTS_PASSWORD_FILE.`);
}
