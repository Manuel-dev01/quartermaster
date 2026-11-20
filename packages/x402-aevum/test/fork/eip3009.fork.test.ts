import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { Facilitator, Ledger, QM_EXTENSION, TUSD8, createEip3009Payment, eip3009Key, type PaymentRequirements, type QmSettleExtension } from "../../src";
import { FORK_CHAIN_ID, acct, createKernel, deal, deployment, forkAvailable, publicClient, relayerNonce, testClient, tusd8Balance } from "./helpers";

const live = await forkAvailable();
const relayer = acct("relayer");
const merchant = acct("merchant").address;
const timings: Record<string, number[]> = { verify: [], settle: [] };

function req(over: Partial<PaymentRequirements> = {}): PaymentRequirements {
  return {
    scheme: "exact",
    network: `eip155:${FORK_CHAIN_ID}`,
    amount: "10000", // 0.01 tUSD8
    asset: TUSD8.address,
    payTo: merchant,
    maxTimeoutSeconds: 120,
    extra: { name: "tUSD8", version: "2" },
    ...over,
  };
}

async function timed<T>(k: "verify" | "settle", fn: () => Promise<T>): Promise<T> {
  const t = performance.now();
  const r = await fn();
  timings[k]!.push(performance.now() - t);
  return r;
}

describe.skipIf(!live)("exact/eip3009 on the Aevum fork", () => {
  let snap: Hex;
  let fac: Facilitator;

  beforeAll(async () => {
    snap = await testClient.snapshot();
    await testClient.setBalance({ address: relayer.address, value: 10n ** 19n });
    await deal(acct("payer").address, 1_000_000n);
    const dep = deployment();
    fac = new Facilitator({
      client: publicClient,
      relayer,
      chainId: FORK_CHAIN_ID,
      ledger: new Ledger(),
      delegationManagers: [dep.KernelDelegationManager],
      limitedCallsEnforcer: dep.LimitedCallsEnforcer,
      receiptTimeoutMs: 15_000,
      receiptPollingMs: 100,
    });
  });

  afterAll(async () => {
    if (snap) await testClient.revert({ id: snap });
    const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
    console.log(`[eip3009 fork] verify avg ${avg(timings.verify!)} ms (n=${timings.verify!.length}), settle avg ${avg(timings.settle!)} ms (n=${timings.settle!.length})`);
  });

  it("EOA payer: verify → settle moves exactly the price to payTo", async () => {
    const payer = acct("payer");
    const r = req();
    const payment = await createEip3009Payment({ signer: { kind: "eoa", account: payer }, requirements: r });
    const before = await tusd8Balance(merchant);
    const v = await timed("verify", () => fac.verify(payment, r));
    expect(v).toMatchObject({ isValid: true, payer: payer.address });
    const s = await timed("settle", () => fac.settle(payment, r));
    expect(s.success).toBe(true);
    expect(s.transaction).toMatch(/^0x[0-9a-f]{64}$/);
    expect(s).toMatchObject({ status: "settled", payer: payer.address, network: "eip155:440050", amount: "10000" });
    expect(await tusd8Balance(merchant)).toBe(before + 10_000n);
    const tx = await publicClient.getTransaction({ hash: s.transaction as Hex });
    expect(tx.type).toBe("legacy");
    expect(tx.from.toLowerCase()).toBe(relayer.address.toLowerCase());
    const view = await fac.getSettlement(s.settlementId!);
    expect(view).toMatchObject({ state: "settled", status: "sequenced", settledBy: "self", transaction: s.transaction });
    expect(view!.events.map((e) => e.state)).toEqual(["received", "verified", "submitted", "sequenced", "settled"]);
  });

  it("replay: same nonce → idempotent stored result, never a second tx; verify rejects it", async () => {
    const payer = acct("payer");
    const r = req();
    const payment = await createEip3009Payment({ signer: { kind: "eoa", account: payer }, requirements: r });
    const first = await fac.settle(payment, r);
    expect(first.success).toBe(true);
    const nonceAfterFirst = await relayerNonce(relayer.address);
    const balAfterFirst = await tusd8Balance(merchant);

    const again = await fac.settle(payment, r);
    expect(again.success).toBe(true);
    expect(again.transaction).toBe(first.transaction);
    expect((again.extensions?.[QM_EXTENSION] as QmSettleExtension).replayed).toBe(true);
    // concurrent replays too
    const many = await Promise.all([fac.settle(payment, r), fac.settle(payment, r), fac.settle(payment, r)]);
    expect(new Set(many.map((m) => m.transaction))).toEqual(new Set([first.transaction]));
    expect(await relayerNonce(relayer.address)).toBe(nonceAfterFirst);
    expect(await tusd8Balance(merchant)).toBe(balAfterFirst);

    const v = await fac.verify(payment, r);
    expect(v).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_nonce_used" });
    expect(v.invalidMessage).toMatch(/can't be spent twice/);
  });

  it("concurrent first settles of one payment send exactly one tx", async () => {
    const r = req();
    const payment = await createEip3009Payment({ signer: { kind: "eoa", account: acct("payer") }, requirements: r });
    const n0 = await relayerNonce(relayer.address);
    const res = await Promise.all([fac.settle(payment, r), fac.settle(payment, r)]);
    expect(res.every((x) => x.success)).toBe(true);
    expect(res[0]!.transaction).toBe(res[1]!.transaction);
    expect(await relayerNonce(relayer.address)).toBe(n0 + 1);
  });

  it("wrong payTo / amount are rejected at verify, before any tx", async () => {
    const payer = acct("payer");
    const r = req();
    const payment = await createEip3009Payment({ signer: { kind: "eoa", account: payer }, requirements: r });
    const n0 = await relayerNonce(relayer.address);

    // seller's requirements differ from what was signed
    const otherPayee = acct("webresearch").address;
    expect(await fac.verify(payment, req({ payTo: otherPayee }))).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_recipient_mismatch" });
    expect(await fac.verify(payment, req({ amount: "20000" }))).toMatchObject({ isValid: false, invalidReason: "invalid_payment_requirements" });

    // a tampered payload: accepted rewritten to a new payee/amount, signature still for the original
    const tampered = { ...payment, accepted: req({ payTo: otherPayee }) };
    expect(await fac.verify(tampered, req({ payTo: otherPayee }))).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_recipient_mismatch" });
    const auth = (payment.payload as { authorization: Record<string, string> }).authorization;
    const bumped = { ...payment, accepted: req({ amount: "1" }), payload: { ...payment.payload, authorization: { ...auth, value: "1" } } };
    expect(await fac.verify(bumped, req({ amount: "1" }))).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_signature" });
    // wrong network / scheme / asset
    expect(await fac.verify(payment, req({ network: "eip155:44005" }))).toMatchObject({ isValid: false, invalidReason: "invalid_network" });
    expect(await fac.verify({ ...payment, accepted: req({ scheme: "upto" }) }, req({ scheme: "upto" }))).toMatchObject({ isValid: false, invalidReason: "unsupported_scheme" });
    // settle refuses the same way, and nothing was broadcast
    const s = await fac.settle(payment, req({ payTo: otherPayee }));
    expect(s).toMatchObject({ success: false, errorReason: "invalid_exact_evm_payload_recipient_mismatch", transaction: "" });
    expect(await relayerNonce(relayer.address)).toBe(n0);
  });

  it("insufficient funds and expired authorizations fail in plain language", async () => {
    const broke = acct("shady");
    const r = req();
    const p1 = await createEip3009Payment({ signer: { kind: "eoa", account: broke }, requirements: r });
    expect(await fac.verify(p1, r)).toMatchObject({ isValid: false, invalidReason: "insufficient_funds" });
    const p2 = await createEip3009Payment({ signer: { kind: "eoa", account: acct("payer") }, requirements: r, validForSeconds: 3 });
    const v = await fac.verify(p2, r);
    expect(v).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_valid_before" });
    expect(v.invalidMessage).toMatch(/expired/);
  });

  it("ERC-1271 payer: a Kernel v3.1 account pays through the bytes-signature overload", async () => {
    const owner = acct("cfo");
    const kernel = await createKernel(owner.address);
    await deal(kernel, 500_000n);
    const r = req({ amount: "25000" });
    const payment = await createEip3009Payment({ signer: { kind: "kernel", address: kernel, owner }, requirements: r });
    const sig = (payment.payload as { signature: Hex }).signature;
    expect(sig.startsWith("0x00")).toBe(true);
    const before = await tusd8Balance(merchant);
    expect(await timed("verify", () => fac.verify(payment, r))).toMatchObject({ isValid: true, payer: kernel });
    const s = await timed("settle", () => fac.settle(payment, r));
    expect(s.success).toBe(true);
    expect(await tusd8Balance(merchant)).toBe(before + 25_000n);
    expect(await tusd8Balance(kernel)).toBe(475_000n);
    expect(fac.ledger.get(eip3009Key(kernel, (payment.payload as { authorization: { nonce: Hex } }).authorization.nonce))!.state).toBe("settled");

    // signed by someone who doesn't own the Kernel
    const bad = await createEip3009Payment({ signer: { kind: "kernel", address: kernel, owner: acct("growth") }, requirements: r });
    expect(await fac.verify(bad, r)).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_signature" });
  });
});
