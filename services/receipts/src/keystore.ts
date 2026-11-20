/**
 * Ethereum V3 keystore (the format `cast wallet import` writes), decrypted in-process with node:crypto:
 * KDF (scrypt or pbkdf2-sha256) → derivedKey; MAC = keccak256(derivedKey[16:32] ‖ ciphertext) must match;
 * key = AES-128-CTR(derivedKey[0:16], iv) over the ciphertext.
 * Errors never include the password, the derived key or the private key.
 */
import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { type Hex, bytesToHex, getAddress, hexToBytes, keccak256 } from "viem";
import { privateKeyToAddress } from "viem/accounts";

interface KdfScrypt {
  kdf: "scrypt";
  kdfparams: { dklen: number; n: number; r: number; p: number; salt: string };
}
interface KdfPbkdf2 {
  kdf: "pbkdf2";
  kdfparams: { dklen: number; c: number; prf: string; salt: string };
}
type CryptoSection = (KdfScrypt | KdfPbkdf2) & { cipher: string; ciphertext: string; cipherparams: { iv: string }; mac: string };

export interface V3Keystore {
  version: 3;
  id?: string;
  address?: string;
  crypto?: CryptoSection;
  Crypto?: CryptoSection;
}

export class KeystoreError extends Error {}

const unhex = (s: string) => Buffer.from(s.replace(/^0x/, ""), "hex");

function deriveKey(c: CryptoSection, password: string): Buffer {
  if (c.kdf === "scrypt") {
    const { dklen, n, r, p, salt } = c.kdfparams;
    return scryptSync(Buffer.from(password, "utf8"), unhex(salt), dklen, { N: n, r, p, maxmem: 128 * n * r * 2 + 16 * 1024 * 1024 });
  }
  if (c.kdf === "pbkdf2") {
    const { dklen, c: iterations, prf, salt } = c.kdfparams;
    if (prf !== "hmac-sha256") throw new KeystoreError(`Unsupported keystore PRF "${prf}" (only hmac-sha256).`);
    return pbkdf2Sync(Buffer.from(password, "utf8"), unhex(salt), iterations, dklen, "sha256");
  }
  throw new KeystoreError(`Unsupported keystore KDF "${(c as { kdf: string }).kdf}".`);
}

/** Returns the private key. Throws KeystoreError with a plain-language reason on any problem. */
export function decryptKeystore(json: string | V3Keystore, password: string): Hex {
  let ks: V3Keystore;
  try {
    ks = typeof json === "string" ? (JSON.parse(json) as V3Keystore) : json;
  } catch {
    throw new KeystoreError("The keystore file isn't valid JSON.");
  }
  const c = ks.crypto ?? ks.Crypto;
  if (ks.version !== 3 || !c) throw new KeystoreError("The keystore isn't an Ethereum V3 keystore.");
  if (c.cipher !== "aes-128-ctr") throw new KeystoreError(`Unsupported keystore cipher "${c.cipher}".`);
  const dk = deriveKey(c, password);
  if (dk.length < 32) throw new KeystoreError("The keystore's derived key is shorter than 32 bytes.");
  const ciphertext = unhex(c.ciphertext);
  const mac = hexToBytes(keccak256(Buffer.concat([dk.subarray(16, 32), ciphertext])));
  const want = unhex(c.mac);
  if (want.length !== mac.length || !timingSafeEqual(Buffer.from(mac), want)) {
    throw new KeystoreError("Wrong keystore password (MAC check failed).");
  }
  const d = createDecipheriv("aes-128-ctr", dk.subarray(0, 16), unhex(c.cipherparams.iv));
  const key = bytesToHex(Buffer.concat([d.update(ciphertext), d.final()]));
  dk.fill(0);
  if (ks.address) {
    const expected = getAddress(ks.address.startsWith("0x") ? ks.address : `0x${ks.address}`);
    if (privateKeyToAddress(key) !== expected) throw new KeystoreError("The decrypted key doesn't match the keystore's address.");
  }
  return key;
}

/** Writes a V3 keystore (scrypt). Used by tests and dev tooling; n defaults low for speed. */
export function encryptKeystore(privateKey: Hex, password: string, opts: { n?: number; r?: number; p?: number } = {}): V3Keystore {
  const { n = 1024, r = 8, p = 1 } = opts;
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const dk = scryptSync(Buffer.from(password, "utf8"), salt, 32, { N: n, r, p, maxmem: 128 * n * r * 2 + 16 * 1024 * 1024 });
  const cipher = createCipheriv("aes-128-ctr", dk.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(hexToBytes(privateKey)), cipher.final()]);
  const mac = keccak256(Buffer.concat([dk.subarray(16, 32), ciphertext]));
  return {
    version: 3,
    id: randomUUID(),
    address: privateKeyToAddress(privateKey).slice(2).toLowerCase(),
    crypto: {
      cipher: "aes-128-ctr",
      ciphertext: ciphertext.toString("hex"),
      cipherparams: { iv: iv.toString("hex") },
      kdf: "scrypt",
      kdfparams: { dklen: 32, n, r, p, salt: salt.toString("hex") },
      mac: mac.slice(2),
    },
  };
}
