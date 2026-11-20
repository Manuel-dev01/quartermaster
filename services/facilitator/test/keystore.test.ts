import { keccak256, toHex } from "viem";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { privateKeyToAddress } from "viem/accounts";
import { KeystoreError, decryptKeystore, encryptKeystore, loadKeystoreSigner, loadSigner, readConfig } from "../src";

// test key derived from a label at runtime (no key material in source)
const KEY = keccak256(toHex("quartermaster-test:keystore"));
const dir = mkdtempSync(join(tmpdir(), "qm-ks-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const hasCast = (() => {
  try {
    execFileSync("cast", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("V3 keystore", () => {
  it("round-trips (scrypt) and checks the MAC", async () => {
    const ks = await encryptKeystore(KEY, "correct horse");
    expect(await decryptKeystore(JSON.stringify(ks), "correct horse")).toBe(KEY);
    await expect(decryptKeystore(ks, "wrong")).rejects.toThrow(/Wrong keystore password/);
  });

  it("errors never contain the password or key", async () => {
    const ks = await encryptKeystore(KEY, "s3cret-pw");
    const err = (await decryptKeystore(ks, "nope-pw").catch((e) => e)) as Error;
    expect(err).toBeInstanceOf(KeystoreError);
    expect(err.message).not.toMatch(/s3cret|nope-pw|2a871d/);
  });

  it("rejects unsupported formats in plain language", async () => {
    const ks = await encryptKeystore(KEY, "x");
    await expect(decryptKeystore({ ...ks, crypto: { ...ks.crypto, cipher: "aes-256-gcm" } }, "x")).rejects.toThrow(/Unsupported keystore cipher/);
    await expect(decryptKeystore("{not json", "x")).rejects.toThrow(/isn't valid JSON/);
  });

  it.skipIf(!hasCast)("decrypts a keystore written by Foundry's cast", async () => {
    const out = join(dir, "cast");
    execFileSync("cast", ["wallet", "import", "qm-test", "--private-key", KEY, "--unsafe-password", "pw-from-cast", "--keystore-dir", out], { stdio: "ignore" });
    const file = join(out, readdirSync(out)[0]!);
    expect(await decryptKeystore(readFileSync(file, "utf8"), "pw-from-cast")).toBe(KEY);
  });

  it("the signer exposes only the address and never prints the key", async () => {
    const ks = join(dir, "relayer.json");
    const pw = join(dir, "relayer.pw");
    writeFileSync(ks, JSON.stringify(await encryptKeystore(KEY, "pw")));
    writeFileSync(pw, "pw\n"); // trailing newline, as editors write it
    const s = await loadKeystoreSigner(ks, pw);
    expect(s.address).toBe(privateKeyToAddress(KEY));
    expect(s.source).toBe("keystore");
    const printed = `${JSON.stringify(s)} ${inspect(s)} ${String(Object.keys(s))}`;
    expect(printed).not.toMatch(/2a871d|privateKey/i);
    expect(Object.isFrozen(s)).toBe(true);
  });

  it("refuses a plaintext dev key on Aevum itself", async () => {
    const cfg = readConfig({ FACILITATOR_DEV_PRIVATE_KEY: KEY });
    await expect(loadSigner(cfg, 44005)).rejects.toThrow(/only allowed on local chains/);
    expect((await loadSigner(cfg, 440050)).source).toBe("dev-key");
    await expect(loadSigner(readConfig({}), 440050)).rejects.toThrow(/No relayer key/);
  });
});
