/**
 * Envelope-encrypted key vault for agent delegate keys.
 *
 *   master password (a file, read by path) ──scrypt(salt)──▶ KEK (32 bytes, held only by this process)
 *   per agent: random data key DK ──AES-256-GCM(KEK, aad = "qm-vault:v1:dk:<name>:<address>")──▶ wrappedKey
 *              private key        ──AES-256-GCM(DK,  aad = "qm-vault:v1:key:<name>:<address>")──▶ sealedKey
 *
 * The AAD binds every ciphertext to its agent name and address, so swapping or editing entries fails the GCM tag
 * check, and a decrypted key must also derive to the recorded address. A known-plaintext "check" blob under the KEK
 * tells a wrong password apart from a tampered entry. The vault file holds no plaintext secret and is written
 * atomically (temp file + rename) with mode 0600 into a git-ignored directory.
 *
 * Nothing here logs, returns or throws key material; errors carry plain-language reasons only.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { inspect } from "node:util";
import { bytesToHex, getAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { decryptKeystore } from "@quartermaster/facilitator";

const scryptAsync = promisify(scrypt) as (pw: Buffer, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;

export const VAULT_FILE = "agents.vault.json";
const CHECK_PLAINTEXT = Buffer.from("quartermaster-vault-check-v1", "utf8");
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export class VaultError extends Error {
  override name = "VaultError";
}

interface Sealed {
  iv: string;
  ct: string;
  tag: string;
}

export interface AgentRecord {
  name: string;
  address: Address;
  /** May sign raw hashes (Kernel v3.1 ERC-1271 owners only). */
  kernelOwner: boolean;
  source: "generated" | `import:${string}`;
  createdAt: string;
  wrappedKey: Sealed;
  sealedKey: Sealed;
}

interface VaultFile {
  version: 1;
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  check: Sealed;
  agents: Record<string, AgentRecord>;
}

/** Public metadata only. */
export type AgentInfo = Pick<AgentRecord, "name" | "address" | "kernelOwner" | "source" | "createdAt">;

function seal(key: Buffer, plaintext: Buffer, aad: string): Sealed {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return { iv: iv.toString("hex"), ct: ct.toString("hex"), tag: c.getAuthTag().toString("hex") };
}

function open(key: Buffer, s: Sealed, aad: string, what: string): Buffer {
  try {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(s.iv, "hex"));
    d.setAAD(Buffer.from(aad, "utf8"));
    d.setAuthTag(Buffer.from(s.tag, "hex"));
    return Buffer.concat([d.update(Buffer.from(s.ct, "hex")), d.final()]);
  } catch {
    throw new VaultError(`The vault entry for ${what} failed its integrity check (it was edited, corrupted or moved).`);
  }
}

const aadDk = (name: string, address: string) => `qm-vault:v1:dk:${name}:${address.toLowerCase()}`;
const aadKey = (name: string, address: string) => `qm-vault:v1:key:${name}:${address.toLowerCase()}`;

/** First line of a password file, without its newline. The caller zeroes the returned buffer. */
export async function readPasswordFile(path: string): Promise<Buffer> {
  const raw = await readFile(path);
  const end = raw.includes(10) ? raw.indexOf(10) : raw.length;
  const line = raw.subarray(0, end);
  const clean = Buffer.from(line.at(-1) === 13 ? line.subarray(0, -1) : line);
  raw.fill(0);
  if (clean.length === 0) throw new VaultError("The password file is empty.");
  return clean;
}

export interface VaultOptions {
  /** scrypt cost for a new vault (tests use a small N). */
  scryptN?: number;
}

export class Vault {
  private constructor(
    readonly path: string,
    private file: VaultFile,
    private readonly kek: Buffer,
  ) {}

  [inspect.custom]() {
    return `Vault(${this.path}, ${Object.keys(this.file.agents).length} agents)`;
  }
  toJSON() {
    return { path: this.path, agents: this.list() };
  }

  /** Open (or create) the vault in `dir` with the master password. The password buffer is zeroed. */
  static async open(dir: string, password: Buffer, o: VaultOptions = {}): Promise<Vault> {
    const path = join(dir, VAULT_FILE);
    try {
      if (!existsSync(path)) {
        const N = o.scryptN ?? 2 ** 17;
        const salt = randomBytes(32);
        const kek = await deriveKek(password, salt, N, 8, 1);
        const file: VaultFile = { version: 1, kdf: { name: "scrypt", N, r: 8, p: 1, salt: salt.toString("hex") }, check: seal(kek, CHECK_PLAINTEXT, "qm-vault:v1:check"), agents: {} };
        const v = new Vault(path, file, kek);
        v.save();
        return v;
      }
      let file: VaultFile;
      try {
        file = JSON.parse(readFileSync(path, "utf8")) as VaultFile;
      } catch {
        throw new VaultError("The vault file isn't valid JSON.");
      }
      if (file.version !== 1 || file.kdf?.name !== "scrypt") throw new VaultError("Unsupported vault format.");
      const { N, r, p, salt } = file.kdf;
      if (!Number.isInteger(N) || N < 2 ** 10 || (N & (N - 1)) !== 0) throw new VaultError("The vault's scrypt parameters are invalid.");
      const kek = await deriveKek(password, Buffer.from(salt, "hex"), N, r, p);
      let check: Buffer;
      try {
        check = open(kek, file.check, "qm-vault:v1:check", "the vault");
      } catch {
        kek.fill(0);
        throw new VaultError("Wrong vault master password (or the vault header was edited).");
      }
      if (!check.equals(CHECK_PLAINTEXT)) throw new VaultError("Wrong vault master password.");
      return new Vault(path, file, kek);
    } finally {
      password.fill(0);
    }
  }

  static async openWithPasswordFile(dir: string, passwordFile: string, o: VaultOptions = {}) {
    return Vault.open(dir, await readPasswordFile(passwordFile), o);
  }

  list(): AgentInfo[] {
    return Object.values(this.file.agents).map(({ name, address, kernelOwner, source, createdAt }) => ({ name, address, kernelOwner, source, createdAt }));
  }

  get(name: string): AgentInfo | undefined {
    return this.list().find((a) => a.name === name);
  }

  byAddress(address: Address): AgentInfo | undefined {
    return this.list().find((a) => a.address.toLowerCase() === address.toLowerCase());
  }

  /** Create a fresh random key for `name`. Returns its address only. */
  generate(name: string, o: { kernelOwner?: boolean } = {}): AgentInfo {
    const key = randomBytes(32);
    try {
      return this.store(name, key, "generated", o.kernelOwner ?? false);
    } finally {
      key.fill(0);
    }
  }

  /** Import from a V3 keystore (e.g. a qm-* Foundry keystore). Both files are read by path inside this process. */
  async importKeystore(name: string, keystorePath: string, passwordPath: string, o: { kernelOwner?: boolean; label?: string } = {}): Promise<AgentInfo> {
    const [json, pw] = await Promise.all([readFile(keystorePath, "utf8"), readPasswordFile(passwordPath)]);
    let hex: Hex;
    try {
      hex = await decryptKeystore(json, pw);
    } finally {
      pw.fill(0);
    }
    const key = Buffer.from(hex.slice(2), "hex");
    try {
      return this.store(name, key, `import:${o.label ?? name}`, o.kernelOwner ?? false);
    } finally {
      key.fill(0);
    }
  }

  setKernelOwner(name: string, kernelOwner: boolean) {
    const a = this.file.agents[name];
    if (!a) throw new VaultError(`There's no agent "${name}" in the vault.`);
    a.kernelOwner = kernelOwner;
    this.save();
  }

  remove(name: string) {
    if (!this.file.agents[name]) throw new VaultError(`There's no agent "${name}" in the vault.`);
    delete this.file.agents[name];
    this.save();
  }

  /**
   * Run `fn` with a viem LocalAccount for `name`. The key is decrypted for the duration of the call only; the
   * account object must not escape `fn` (callers return signatures, never the account).
   */
  async withAccount<T>(name: string, fn: (account: ReturnType<typeof privateKeyToAccount>) => Promise<T>): Promise<T> {
    const a = this.file.agents[name];
    if (!a) throw new VaultError(`There's no agent "${name}" in the vault.`);
    const dk = open(this.kek, a.wrappedKey, aadDk(a.name, a.address), `agent "${name}"`);
    let key: Buffer | undefined;
    try {
      key = open(dk, a.sealedKey, aadKey(a.name, a.address), `agent "${name}"`);
      if (key.length !== 32) throw new VaultError(`The vault entry for agent "${name}" doesn't hold a 32-byte key.`);
      const hex = bytesToHex(key);
      if (privateKeyToAddress(hex).toLowerCase() !== a.address.toLowerCase()) throw new VaultError(`The vault entry for agent "${name}" doesn't match its address.`);
      return await fn(privateKeyToAccount(hex));
    } finally {
      dk.fill(0);
      key?.fill(0);
    }
  }

  /** Zero the master key; the vault can't be used afterwards. */
  close() {
    this.kek.fill(0);
  }

  // ---------------------------------------------------------------- internals

  private store(name: string, key: Buffer, source: AgentRecord["source"], kernelOwner: boolean): AgentInfo {
    if (!NAME_RE.test(name)) throw new VaultError(`Agent names are lower-case letters, digits and dashes (got "${name}").`);
    if (this.file.agents[name]) throw new VaultError(`The vault already has an agent "${name}".`);
    if (key.length !== 32) throw new VaultError("A key must be 32 bytes.");
    const address = getAddress(privateKeyToAddress(bytesToHex(key)));
    const clash = this.byAddress(address);
    if (clash) throw new VaultError(`That key is already in the vault as "${clash.name}".`);
    const dk = randomBytes(32);
    try {
      const rec: AgentRecord = {
        name,
        address,
        kernelOwner,
        source,
        createdAt: new Date().toISOString(),
        wrappedKey: seal(this.kek, dk, aadDk(name, address)),
        sealedKey: seal(dk, key, aadKey(name, address)),
      };
      this.file.agents[name] = rec;
      this.save();
      return this.get(name)!;
    } finally {
      dk.fill(0);
    }
  }

  private save() {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.file, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

async function deriveKek(password: Buffer, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return scryptAsync(password, salt, 32, { N, r, p, maxmem: 256 * N * r + 64 * 1024 * 1024 });
}
