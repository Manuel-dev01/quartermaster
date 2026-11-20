import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hex } from "viem";
import {
  Facilitator,
  Ledger,
  QM_EXTENSION,
  TUSD8,
  createErc7710Payment,
  decodePermissionContext,
  delegationHash,
  delegationManagerAbi,
  erc7710Key,
  type PaymentRequirements,
  type QmSettleExtension,
} from "../../src";
import { FORK_CHAIN_ID, acct, deployment, forkAvailable, publicClient, relayerNonce, testClient, tusd8Balance } from "./helpers";
import { buildTree, revokeRoot, type Tree } from "./tree";

const live = await forkAvailable();
const relayer = acct("relayer");
const research = acct("research");
const merchant = acct("merchant").address;

describe.skipIf(!live)("exact/erc7710 on the Aevum fork (live KernelDelegationManager)", () => {
  let snap: Hex;
  let fac: Facilitator;
  let tree: Tree;
  const dep = deployment();

  const req = (over: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
    scheme: "exact",
    network: `eip155:${FORK_CHAIN_ID}`,
    amount: "10000",
    asset: TUSD8.address,
    payTo: merchant,
    maxTimeoutSeconds: 120,
    extra: { assetTransferMethod: "erc7710", name: "tUSD8", version: "2", delegationManager: dep.KernelDelegationManager, delegate: relayer.address },
    ...over,
  });

  const pay = (r: PaymentRequirements, opts: { proofFor?: `0x${string}` } = {}) =>
    createErc7710Payment({
      requirements: r,
      parentChain: tree.parentChain,
      leafSigner: research,
      deployment: dep,
      realm: tree.treasury,
      payeeProof: tree.payees.proof(opts.proofFor ?? (r.payTo as `0x${string}`)),
    });

  beforeAll(async () => {
    snap = await testClient.snapshot();
    await testClient.setBalance({ address: relayer.address, value: 10n ** 19n });
    tree = await buildTree(dep);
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
  });

  it("local delegation hashes equal DelegationManager.getDelegationHash", async () => {
    for (const d of [tree.root, tree.mid]) {
      const onchain = await publicClient.readContract({
        address: dep.KernelDelegationManager,
        abi: delegationManagerAbi,
        functionName: "getDelegationHash",
        args: [{ ...d, caveats: d.caveats.map((c) => ({ ...c })) }],
      });
      expect(onchain).toBe(delegationHash(d));
    }
  });

  it("3-link chain: treasury → Growth → Research → single-use leaf to the facilitator pays the merchant", async () => {
    const r = req();
    const { payment, leaf } = await pay(r);
    const chain = decodePermissionContext((payment.payload as { permissionContext: Hex }).permissionContext);
    expect(chain.length).toBe(3);
    expect(chain[0]!.delegate).toBe(relayer.address);
    const [mBefore, tBefore] = [await tusd8Balance(merchant), await tusd8Balance(tree.treasury)];

    let t = performance.now();
    const v = await fac.verify(payment, r);
    const verifyMs = performance.now() - t;
    expect(v).toMatchObject({ isValid: true, payer: tree.treasury });
    t = performance.now();
    const s = await fac.settle(payment, r);
    const settleMs = performance.now() - t;
    expect(s).toMatchObject({ success: true, status: "settled", payer: tree.treasury, settlementId: erc7710Key(delegationHash(leaf)) });
    expect(await tusd8Balance(merchant)).toBe(mBefore + 10_000n);
    expect(await tusd8Balance(tree.treasury)).toBe(tBefore - 10_000n);
    const rc = await publicClient.getTransactionReceipt({ hash: s.transaction as Hex });
    console.log(`[erc7710 fork] 3-link redeem gas ${rc.gasUsed}; verify ${Math.round(verifyMs)} ms, settle ${Math.round(settleMs)} ms`);
    expect(rc.gasUsed).toBeLessThan(1_000_000n);
  });

  it("replay of the same leaf: stored result, no second tx; verify says already redeemed", async () => {
    const r = req();
    const { payment } = await pay(r);
    let t = performance.now();
    expect((await fac.verify(payment, r)).isValid).toBe(true);
    const warmVerify = performance.now() - t;
    t = performance.now();
    const first = await fac.settle(payment, r);
    console.log(`[erc7710 fork] warm verify ${Math.round(warmVerify)} ms, settle ${Math.round(performance.now() - t)} ms`);
    expect(first.success).toBe(true);
    const n = await relayerNonce(relayer.address);
    const again = await fac.settle(payment, r);
    expect(again).toMatchObject({ success: true, transaction: first.transaction });
    expect((again.extensions?.[QM_EXTENSION] as QmSettleExtension).replayed).toBe(true);
    expect(await relayerNonce(relayer.address)).toBe(n);
    expect(await fac.verify(payment, r)).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_delegation_used" });
    // a fresh facilitator (empty ledger) still refuses: LimitedCalls(1) is spent on chain
    const fresh = new Facilitator({ client: publicClient, relayer, chainId: FORK_CHAIN_ID, ledger: new Ledger(), delegationManagers: [dep.KernelDelegationManager], limitedCallsEnforcer: dep.LimitedCallsEnforcer });
    expect(await fresh.verify(payment, r)).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_delegation_used" });
  });

  it("wrong payTo / amount rejected at verify", async () => {
    const r = req();
    const { payment } = await pay(r);
    const other = acct("webresearch").address;
    expect(await fac.verify(payment, req({ payTo: other }))).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_recipient_mismatch" });
    expect(await fac.verify(payment, req({ amount: "20000" }))).toMatchObject({ isValid: false, invalidReason: "invalid_payment_requirements" });
    // the leaf caps the transfer at exactly the price: rewriting both sides to a bigger amount fails on chain
    const bigger = req({ amount: "20000" });
    const v = await fac.verify({ ...payment, accepted: bigger }, bigger);
    expect(v).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_delegation" });
    expect(v.invalidMessage).toMatch(/spending cap/);
  });

  it("a lookalike payee outside the verified set is refused with a plain reason", async () => {
    const shady = acct("shady").address;
    const r = req({ payTo: shady });
    const { payment } = await pay(r, { proofFor: merchant }); // no valid proof exists for the lookalike
    const v = await fac.verify(payment, r);
    expect(v).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_delegation" });
    expect(v.invalidMessage).toMatch(/isn't on the verified payee list/);
  });

  it("refuses a leaf that isn't addressed to this facilitator, and untrusted managers", async () => {
    const r = req({ extra: { ...req().extra, delegate: acct("growth").address } });
    const { payment } = await pay(r);
    expect(await fac.verify(payment, req())).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_delegation" });
    const ok = await pay(req());
    const evil = { ...ok.payment, payload: { ...ok.payment.payload, delegationManager: TUSD8.address } };
    expect(await fac.verify(evil, req())).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_delegation_manager" });
  });

  it("revoking the root blocks every chain through it (plain-language reason)", async () => {
    const r = req();
    const { payment } = await pay(r);
    expect((await fac.verify(payment, r)).isValid).toBe(true);
    await revokeRoot(tree);
    const v = await fac.verify(payment, r);
    expect(v).toMatchObject({ isValid: false, invalidReason: "invalid_exact_evm_payload_delegation" });
    expect(v.invalidMessage).toMatch(/revoked/);
    const s = await fac.settle(payment, r);
    expect(s).toMatchObject({ success: false, transaction: "" });
  });
});
