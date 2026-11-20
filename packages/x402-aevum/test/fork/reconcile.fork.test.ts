/**
 * settlement_pending and reconciliation, with anvil's automine off so receipts arrive only when we mine.
 * The rule under test: a payment key that was submitted is never sent as a *new* tx until the receipt
 * and the on-chain authorization state have been reconciled.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createWalletClient, http, type Hex } from "viem";
import { Facilitator, Ledger, QM_EXTENSION, TUSD8, createEip3009Payment, type PaymentRequirements, type QmSettleExtension } from "../../src";
import { FORK_CHAIN_ID, FORK_RPC, acct, deal, deployment, forkAvailable, forkChain, publicClient, relayerNonce, testClient, tusd8Balance } from "./helpers";

const live = await forkAvailable();
const relayer = acct("relayer");
const merchant = acct("merchant").address;
const r: PaymentRequirements = {
  scheme: "exact",
  network: `eip155:${FORK_CHAIN_ID}`,
  amount: "7000",
  asset: TUSD8.address,
  payTo: merchant,
  maxTimeoutSeconds: 300,
  extra: { name: "tUSD8", version: "2" },
};
const ext = (s: { extensions?: Record<string, unknown> }) => s.extensions?.[QM_EXTENSION] as QmSettleExtension;
const poolSize = async () => (await relayerNonce(relayer.address, "pending")) - (await relayerNonce(relayer.address, "latest"));

describe.skipIf(!live)("settlement_pending and reconciliation (fork, automine off)", () => {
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
      receiptTimeoutMs: 400, // short: we want settlement_pending
      receiptPollingMs: 50,
    });
  });
  afterEach(async () => {
    await testClient.setAutomine(true);
  });
  afterAll(async () => {
    if (snap) await testClient.revert({ id: snap });
  });

  const newPayment = () => createEip3009Payment({ signer: { kind: "eoa", account: acct("payer") }, requirements: r });

  it("pending → retry with the same payload returns the stored result (no 2nd tx) → mined → settled", async () => {
    await testClient.setAutomine(false);
    const payment = await newPayment();
    const s1 = await fac.settle(payment, r);
    expect(s1).toMatchObject({ success: false, errorReason: "settlement_pending", status: "pending" });
    expect(s1.transaction).toMatch(/^0x[0-9a-f]{64}$/);
    expect(s1.txHash).toBe(s1.transaction);
    expect(s1.settlementId).toMatch(/^eip3009:/);
    expect(await poolSize()).toBe(1);

    const s2 = await fac.settle(payment, r);
    expect(s2).toMatchObject({ errorReason: "settlement_pending", transaction: s1.transaction });
    expect(ext(s2).replayed).toBe(true);
    expect(await poolSize()).toBe(1); // still just the one tx
    expect(await fac.verify(payment, r)).toMatchObject({ isValid: false, invalidReason: "payment_in_progress" });
    expect((await fac.getSettlement(s1.settlementId!))!.status).toBe("submitted");

    await testClient.mine({ blocks: 1 });
    expect(await fac.reconcilePending()).toMatchObject({ checked: 1, settled: 1 });
    const s3 = await fac.settle(payment, r);
    expect(s3).toMatchObject({ success: true, status: "settled", transaction: s1.transaction });
    expect((await fac.getSettlement(s1.settlementId!))!.status).toBe("sequenced");
  });

  it("a dropped tx is re-broadcast byte-for-byte (same hash), never re-signed", async () => {
    await testClient.setAutomine(false);
    const payment = await newPayment();
    const s1 = await fac.settle(payment, r);
    expect(s1.errorReason).toBe("settlement_pending");
    await testClient.dropTransaction({ hash: s1.transaction as Hex });
    expect(await poolSize()).toBe(0);
    await fac.reconcilePending(); // not mined, not consumed, nonce still free → identical raw goes back in
    expect(await poolSize()).toBe(1);
    await testClient.mine({ blocks: 1 });
    await fac.reconcilePending();
    const done = await fac.settle(payment, r);
    expect(done).toMatchObject({ success: true, transaction: s1.transaction });
  });

  it("if the relayer nonce was taken by another tx, the row fails safely and a new settle succeeds", async () => {
    await testClient.setAutomine(false);
    const payment = await newPayment();
    const s1 = await fac.settle(payment, r);
    const nonce = (await publicClient.getTransaction({ hash: s1.transaction as Hex })).nonce;
    await testClient.dropTransaction({ hash: s1.transaction as Hex });
    // something else (an operator, another process) uses that nonce
    const w = createWalletClient({ account: relayer, chain: forkChain, transport: http(FORK_RPC) });
    await w.sendTransaction({ to: relayer.address, value: 0n, nonce, type: "legacy", gasPrice: await publicClient.getGasPrice(), gas: 21_000n });
    await testClient.mine({ blocks: 1 });
    expect(await fac.reconcilePending()).toMatchObject({ failed: 1 });
    const view = await fac.getSettlement(s1.settlementId!);
    expect(view).toMatchObject({ state: "failed", status: "failed" });
    expect(view!.errorMessage).toMatch(/dropped. Nothing was paid/);
    await testClient.setAutomine(true);
    const before = await tusd8Balance(merchant);
    const s2 = await fac.settle(payment, r); // authorization still unused on chain → new attempt allowed
    expect(s2.success).toBe(true);
    expect(s2.transaction).not.toBe(s1.transaction);
    expect(await tusd8Balance(merchant)).toBe(before + 7_000n);
    expect((await fac.getSettlement(s1.settlementId!))!.attempts).toBe(2);
  });

  it("someone else submits the authorization first: adopted as settled (by other) after checking it paid payTo", async () => {
    await testClient.setAutomine(false);
    const payment = await newPayment();
    const s1 = await fac.settle(payment, r);
    const ours = await publicClient.getTransaction({ hash: s1.transaction as Hex });
    await testClient.dropTransaction({ hash: s1.transaction as Hex });
    const thief = acct("growth");
    await testClient.setBalance({ address: thief.address, value: 10n ** 19n });
    const w = createWalletClient({ account: thief, chain: forkChain, transport: http(FORK_RPC) });
    const theirs = await w.sendTransaction({ to: TUSD8.address, data: ours.input, type: "legacy", gasPrice: await publicClient.getGasPrice(), gas: 200_000n });
    await testClient.mine({ blocks: 1 });
    await fac.reconcilePending();
    const s2 = await fac.settle(payment, r);
    expect(s2).toMatchObject({ success: true, transaction: theirs });
    expect((await fac.getSettlement(s1.settlementId!))!.settledBy).toBe("other");
  });
});
