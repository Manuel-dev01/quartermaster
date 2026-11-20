/**
 * Ethereum V3 keystore (Web3 Secret Storage), as written by `cast wallet new` / Foundry:
 * scrypt or pbkdf2-hmac-sha256 KDF, keccak256 MAC, aes-128-ctr. Decrypted in-process with node:crypto.
 *
 * Nothing here logs, returns in an error, or keeps a copy of the password or the key: buffers are
 * zeroed after use and errors carry only plain-language reasons.
 */
import { createCipheriv, createDecipheriv, pbkdf2, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { bytesToHex, hexToBytes, keccak256, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";

const scryptAsync = promisify(scrypt) as (pw: Buffer, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;
const pbkdf2Async = promisify(pbkdf2);

export interface KeystoreV3 {
  version: 3;
  id?: string;
  address?: string;
  crypto: {
    cipher: string;
    cipherparams: { iv: string };
    ciphertext: string;
    kdf: string;
    kdfparams: Record<string, unknown>;
    mac: string;
  };
}

export class KeystoreError extends Error {
  override name = "KeystoreError";
}

const strip = (h: string) => (h.startsWith("0x") ? h.slice(2) : h);
const buf = (h: string) => Buffer.from(strip(h), "hex");

async function deriveKey(kdf: string, p: Record<string, unknown>, password: Buffer): Promise<Buffer> {
  const salt = buf(String(p.salt ?? ""));
  const dklen = Number(p.dklen ?? 32);
  if (dklen < 32) throw new KeystoreError("The keystore's key length is too short.");
  if (kdf === "scrypt") {
    const N = Number(p.n);
    const r = Number(p.r);
    const pp = Number(p.p);
    if (!Number.isInteger(N) || N < 2 || (N & (N - 1)) !== 0 || !r || !pp) throw new KeystoreError("The keystore's scrypt parameters are invalid.");
    return scryptAsync(password, salt, dklen, { N, r, p: pp, maxmem: 256 * N * r + 64 * 1024 * 1024 });
  }
  if (kdf === "pbkdf2") {
    if (p.prf !== "hmac-sha256") throw new KeystoreError(`Unsupported pbkdf2 PRF "${String(p.prf)}".`);
    return pbkdf2Async(password, salt, Number(p.c), dklen, "sha256");
  }
  throw new KeystoreError(`Unsupported keystore KDF "${kdf}".`);
}

/** Decrypt a V3 keystore. Returns the 32-byte private key; the caller must not log or persist it. */
export async function decryptKeystore(json: string | KeystoreV3, password: string | Buffer): Promise<Hex> {
  let ks: KeystoreV3;
  try {
    ks = typeof json === "string" ? (JSON.parse(json) as KeystoreV3) : json;
  } catch {
    throw new KeystoreError("The keystore file isn't valid JSON.");
  }
  // Some writers use "Crypto"
  const c = ks.crypto ?? (ks as unknown as { Crypto: KeystoreV3["crypto"] }).Crypto;
  if (ks.version !== 3 || !c) throw new KeystoreError("Only version-3 keystores are supported.");
  if (c.cipher !== "aes-128-ctr") throw new KeystoreError(`Unsupported keystore cipher "${c.cipher}".`);
  const pw = Buffer.isBuffer(password) ? Buffer.from(password) : Buffer.from(password.replace(/\r?\n$/, ""), "utf8");
  const dk = await deriveKey(c.kdf, c.kdfparams, pw);
  pw.fill(0);
  try {
    const ciphertext = buf(c.ciphertext);
    const mac = buf(keccak256(Buffer.concat([dk.subarray(16, 32), ciphertext])));
    const expected = buf(c.mac);
    if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) throw new KeystoreError("Wrong keystore password (MAC mismatch).");
    const decipher = createDecipheriv("aes-128-ctr", dk.subarray(0, 16), buf(c.cipherparams.iv));
    const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (key.length !== 32) throw new KeystoreError("The keystore doesn't hold a 32-byte key.");
    const hex = bytesToHex(key);
    key.fill(0);
    if (ks.address && privateKeyToAddress(hex).toLowerCase() !== `0x${strip(ks.address).toLowerCase()}`)
      throw new KeystoreError("The decrypted key doesn't match the keystore's address.");
    return hex;
  } finally {
    dk.fill(0);
  }
}

/** Write a V3 keystore (scrypt). For tests and local dev keys only. */
export async function encryptKeystore(privateKey: Hex, password: string, opts: { n?: number; r?: number; p?: number } = {}): Promise<KeystoreV3> {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const n = opts.n ?? 8192;
  const r = opts.r ?? 8;
  const p = opts.p ?? 1;
  const dk = await scryptAsync(Buffer.from(password, "utf8"), salt, 32, { N: n, r, p, maxmem: 256 * n * r + 64 * 1024 * 1024 });
  const cipher = createCipheriv("aes-128-ctr", dk.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(hexToBytes(privateKey)), cipher.final()]);
  const mac = keccak256(Buffer.concat([dk.subarray(16, 32), ciphertext]));
  dk.fill(0);
  return {
    version: 3,
    id: randomUUID(),
    address: strip(privateKeyToAddress(privateKey)).toLowerCase(),
    crypto: {
      cipher: "aes-128-ctr",
      cipherparams: { iv: iv.toString("hex") },
      ciphertext: ciphertext.toString("hex"),
      kdf: "scrypt",
      kdfparams: { dklen: 32, n, r, p, salt: salt.toString("hex") },
      mac: strip(mac),
    },
  };
}
