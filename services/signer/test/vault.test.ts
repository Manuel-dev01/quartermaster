import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { keccak256, recoverMessageAddress, toHex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { encryptKeystore } from "@quartermaster/facilitator";
import { VAULT_FILE, Vault, VaultError } from "../src/vault";

const root = mkdtempSync(join(tmpdir(), "qm-vault-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(root, `v${n++}`);
const pw = (s = "master-pw-for-tests") => Buffer.from(s, "utf8");
const FAST = { scryptN: 2 ** 10 };
const IMPORT_KEY = keccak256(toHex("quartermaster-test:vault:import"));

describe("vault", () => {
  it("round-trips: generate, reopen, sign", async () => {
    const dir = fresh();
    const v = await Vault.open(dir, pw(), FAST);
    const a = v.generate("research");
    const b = v.generate("cfo", { kernelOwner: true });
    v.close();
    const v2 = await Vault.open(dir, pw(), FAST);
    expect(v2.list().map((x) => [x.name, x.address, x.kernelOwner])).toEqual([
      ["research", a.address, false],
      ["cfo", b.address, true],
    ]);
    const sig = await v2.withAccount("research", (acct) => acct.signMessage({ message: "hi" }));
    expect(await recoverMessageAddress({ message: "hi", signature: sig })).toBe(a.address);
  });

  it("the file holds no plaintext key, and inspect/JSON show no secrets", async () => {
    const dir = fresh();
    const ksDir = fresh();
    const v = await Vault.open(dir, pw(), FAST);
    const ks = await encryptKeystore(IMPORT_KEY, "ks-pw", { n: 1024 });
    const { mkdirSync } = await import("node:fs");
    mkdirSync(ksDir, { recursive: true });
    writeFileSync(join(ksDir, "ks.json"), JSON.stringify(ks));
    writeFileSync(join(ksDir, "ks.pw"), "ks-pw\n");
    const a = await v.importKeystore("growth", join(ksDir, "ks.json"), join(ksDir, "ks.pw"), { label: "qm-agent-growth" });
    expect(a.address).toBe(privateKeyToAddress(IMPORT_KEY));
    expect(a.source).toBe("import:qm-agent-growth");
    const raw = readFileSync(join(dir, VAULT_FILE), "utf8");
    expect(raw).not.toContain(IMPORT_KEY.slice(2));
    expect(raw).not.toContain("master-pw-for-tests");
    expect(inspect(v)).not.toContain(IMPORT_KEY.slice(2));
    expect(JSON.stringify(v)).not.toContain(IMPORT_KEY.slice(2));
    await expect(v.importKeystore("again", join(ksDir, "ks.json"), join(ksDir, "ks.pw"))).rejects.toThrow(/already in the vault as "growth"/);
  });

  it("a wrong master password is reported as such", async () => {
    const dir = fresh();
    (await Vault.open(dir, pw(), FAST)).generate("a");
    await expect(Vault.open(dir, pw("nope"), FAST)).rejects.toThrow(/Wrong vault master password/);
  });

  it("detects tampering: edited ciphertext, swapped entries, edited address", async () => {
    const dir = fresh();
    const v = await Vault.open(dir, pw(), FAST);
    v.generate("a");
    v.generate("b");
    v.close();
    const path = join(dir, VAULT_FILE);
    const orig = readFileSync(path, "utf8");
    const edit = async (f: (j: any) => void) => {
      const j = JSON.parse(orig);
      f(j);
      writeFileSync(path, JSON.stringify(j));
      return Vault.open(dir, pw(), FAST);
    };
    // flip one ciphertext byte of a's sealed key
    let t = await edit((j) => {
      const ct: string = j.agents.a.sealedKey.ct;
      j.agents.a.sealedKey.ct = (ct[0] === "0" ? "1" : "0") + ct.slice(1);
    });
    await expect(t.withAccount("a", async () => 1)).rejects.toThrow(VaultError);
    await expect(t.withAccount("a", async () => 1)).rejects.toThrow(/integrity check/);
    await expect(t.withAccount("b", async () => 1)).resolves.toBe(1);
    // swap a's and b's ciphertexts (AAD binds each to its name and address)
    t = await edit((j) => {
      const x = j.agents.a.wrappedKey;
      j.agents.a.wrappedKey = j.agents.b.wrappedKey;
      j.agents.b.wrappedKey = x;
    });
    await expect(t.withAccount("a", async () => 1)).rejects.toThrow(/integrity check/);
    // point a at another address
    t = await edit((j) => {
      j.agents.a.address = j.agents.b.address;
    });
    await expect(t.withAccount("a", async () => 1)).rejects.toThrow(/integrity check/);
    // the auth tag
    t = await edit((j) => {
      j.agents.b.sealedKey.tag = "00".repeat(16);
    });
    await expect(t.withAccount("b", async () => 1)).rejects.toThrow(/integrity check/);
    // the header check blob
    await expect(
      edit((j) => {
        j.check.ct = "00" + j.check.ct.slice(2);
      }),
    ).rejects.toThrow(/master password|header/);
  });

  it("validates names and refuses duplicates", async () => {
    const v = await Vault.open(fresh(), pw(), FAST);
    expect(() => v.generate("Bad Name")).toThrow(/lower-case/);
    v.generate("ok-1");
    expect(() => v.generate("ok-1")).toThrow(/already has/);
    await expect(v.withAccount("missing", async () => 1)).rejects.toThrow(/no agent "missing"/);
  });

  it("errors never contain the key or the passwords", async () => {
    const dir = fresh();
    const ksDir = fresh();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(ksDir, { recursive: true });
    writeFileSync(join(ksDir, "ks.json"), JSON.stringify(await encryptKeystore(IMPORT_KEY, "right-pw", { n: 1024 })));
    writeFileSync(join(ksDir, "ks.pw"), "wrong-pw\n");
    const v = await Vault.open(dir, pw(), FAST);
    const err = (await v.importKeystore("x", join(ksDir, "ks.json"), join(ksDir, "ks.pw")).catch((e) => e)) as Error;
    expect(err.message).toMatch(/Wrong keystore password/);
    expect(err.message).not.toMatch(/right-pw|wrong-pw|master-pw/);
    expect(err.message).not.toContain(IMPORT_KEY.slice(2, 12));
  });
});
