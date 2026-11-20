import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Hex, getAddress, zeroAddress, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount, privateKeyToAddress } from "viem/accounts";
import { afterAll, describe, expect, it } from "vitest";
import { type ReceiptMessage, receiptId, recoverReceiptSigner, requestHashOf, signReceipt } from "../src/eip712.ts";
import { signatureHeader, verifySignature } from "../src/hmac.ts";
import { KeystoreError, decryptKeystore, encryptKeystore } from "../src/keystore.ts";
import { devReceiptsKey, loadReceiptSigner } from "../src/signer.ts";

const dir = mkdtempSync(join(tmpdir(), "qm-receipts-ks-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("V3 keystore", () => {
  const key = generatePrivateKey();
  const ks = encryptKeystore(key, "correct horse");

  it("round-trips and checks the address", () => {
    expect(decryptKeystore(JSON.stringify(ks), "correct horse")).toBe(key);
    expect(`0x${ks.address}`.toLowerCase()).toBe(privateKeyToAddress(key).toLowerCase());
  });

  it("rejects a wrong password without echoing it", () => {
    let err: unknown;
    try {
      decryptKeystore(ks, "hunter2-secret");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(KeystoreError);
    expect((err as Error).message).toBe("Wrong keystore password (MAC check failed).");
    expect((err as Error).message).not.toContain("hunter2");
  });

  it("rejects a tampered ciphertext, a foreign address and non-V3 input", () => {
    const flipped = { ...ks, crypto: { ...ks.crypto!, ciphertext: ks.crypto!.ciphertext.replace(/^./, (c) => (c === "0" ? "1" : "0")) } };
    expect(() => decryptKeystore(flipped, "correct horse")).toThrow(/MAC check failed/);
    expect(() => decryptKeystore({ ...ks, address: "00".repeat(20) }, "correct horse")).toThrow(/doesn't match/);
    expect(() => decryptKeystore("{", "x")).toThrow(/valid JSON/);
    expect(() => decryptKeystore({ version: 3 } as never, "x")).toThrow(/V3 keystore/);
  });

  it("decrypts the 'Crypto' capitalisation some tools write", () => {
    const { crypto, ...rest } = ks;
    expect(decryptKeystore({ ...rest, Crypto: crypto }, "correct horse")).toBe(key);
  });
});

describe("receipts signer", () => {
  it("uses the dev key only on local chains", () => {
    expect(loadReceiptSigner(31337, {}).account.address).toBe(privateKeyToAccount(devReceiptsKey()).address);
    expect(loadReceiptSigner(440050, {}).source).toBe("dev-key");
    expect(() => loadReceiptSigner(44005, {})).toThrow(/needs a real receipts key/);
  });

  it("unlocks a keystore from files (trailing newline in the password file is ignored)", () => {
    const key = generatePrivateKey();
    writeFileSync(join(dir, "ks.json"), JSON.stringify(encryptKeystore(key, "pw")));
    writeFileSync(join(dir, "pw.txt"), "pw\n");
    const s = loadReceiptSigner(44005, { QM_RECEIPTS_KEYSTORE: join(dir, "ks.json"), QM_RECEIPTS_PASSWORD_FILE: join(dir, "pw.txt") });
    expect(s).toMatchObject({ source: "keystore" });
    expect(s.account.address).toBe(privateKeyToAddress(key));
    writeFileSync(join(dir, "bad.txt"), "nope");
    expect(() => loadReceiptSigner(44005, { QM_RECEIPTS_KEYSTORE: join(dir, "ks.json"), QM_RECEIPTS_PASSWORD_FILE: join(dir, "bad.txt") })).toThrow(
      "Couldn't unlock the receipts keystore: Wrong keystore password (MAC check failed).",
    );
    expect(() => loadReceiptSigner(44005, { QM_RECEIPTS_KEYSTORE: join(dir, "ks.json") })).toThrow(/PASSWORD_FILE/);
  });
});

describe("EIP-712 receipts", () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const msg: ReceiptMessage = {
    authorityChain: [`0x${"b0".repeat(32)}`, `0x${"c8".repeat(32)}`, `0x${"cb".repeat(32)}`],
    payer: "0xC19314F353a846E5E3332c69B596CC7731295A68",
    agent: zeroAddress,
    payee: getAddress("0xfd0f2b2d6f0396ac8d2551bca376c211f19d4c29"),
    amount: 10_000n,
    asset: "0x456569838f1d43009A91ebA4263147Afd7233483",
    purpose: zeroHash,
    requestHash: requestHashOf("https://vendor.example/market?q=1"),
    txHash: `0x${"36".repeat(32)}`,
    logIndex: 4,
    blockNumber: 3606416n,
    batchNumber: 545530n,
    finalityStage: 5,
    blockTimestamp: 1795121495n,
    issuedAt: 1795126344n,
  };

  it("signs and recovers; any field change breaks it", async () => {
    const sig = await signReceipt(account, 44005, msg);
    expect(await recoverReceiptSigner(44005, msg, sig)).toBe(account.address);
    expect(await recoverReceiptSigner(44005, { ...msg, amount: 10_001n }, sig)).not.toBe(account.address);
    expect(await recoverReceiptSigner(44005, { ...msg, finalityStage: 3 }, sig)).not.toBe(account.address);
    expect(await recoverReceiptSigner(440050, msg, sig)).not.toBe(account.address); // chain-bound
  });

  it("ids are deterministic per (chain, tx, logIndex)", () => {
    const tx = `0x${"36".repeat(32)}` as Hex;
    expect(receiptId(44005, tx, 4)).toBe(receiptId(44005, tx, 4));
    expect(receiptId(44005, tx, 4)).not.toBe(receiptId(44005, tx, 5));
    expect(receiptId(44005, tx, 4)).not.toBe(receiptId(440050, tx, 4));
    expect(requestHashOf(null)).toBe(zeroHash);
  });
});

describe("x-qday-signature HMAC", () => {
  const secret = "whsec_test";
  const body = '{"type":"receipt.created","receipt":{"id":"0x01"}}';

  it("signs `${t}.${body}` with HMAC-SHA256", () => {
    const expected = createHmac("sha256", secret).update(`1795126344.${body}`).digest("hex");
    expect(signatureHeader(secret, 1795126344, body)).toBe(`t=1795126344,v1=${expected}`);
  });

  it("verifies, and rejects tampering, replays and malformed headers", () => {
    const h = signatureHeader(secret, 1000, body);
    expect(verifySignature(secret, h, body, { nowS: 1100 })).toEqual({ ok: true, timestamp: 1000 });
    expect(verifySignature(secret, h, body.replace("0x01", "0x02"), { nowS: 1100 })).toEqual({ ok: false, reason: "signature doesn't match the body" });
    expect(verifySignature("other", h, body, { nowS: 1100 }).ok).toBe(false);
    expect(verifySignature(secret, h, body, { nowS: 1000 + 301 })).toEqual({ ok: false, reason: "signature timestamp is too old or in the future" });
    expect(verifySignature(secret, "v1=abc", body).ok).toBe(false);
    expect(verifySignature(secret, null, body)).toEqual({ ok: false, reason: "missing x-qday-signature header" });
  });
});
