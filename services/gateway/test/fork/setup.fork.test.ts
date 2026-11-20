/**
 * Setup wizard, end to end on the fork with a fresh owner key: plan (one UserOp: deploy Kernel v3.1 from the factory,
 * install the KernelDelegationManager as executor, make the owner the realm's guardian) → the owner's wallet signs
 * the userOpHash (personal_sign) → the gateway's ops key relays EntryPoint.handleOps through the signer's /sign-tx.
 * Then the new treasury is used for real: funded, the owner signs a root grant, an agent pays MarketData over x402.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as api from "@quartermaster/api";
import { breakerRegistryAbi, grantRoot, payX402 } from "@quartermaster/sdk";
import { ENTRY_POINT, entryPointAbi, kernelAbi, pack, type UserOpJson } from "../../src";
import { VENDORS, call, client, dealTusd8, startForkStack, unavailable } from "./env";

const skip = await unavailable();
if (skip) console.warn(`[gateway setup fork] skipped: ${skip}`);

describe.skipIf(Boolean(skip))("setup wizard on the fork", () => {
  let s: Awaited<ReturnType<typeof startForkStack>>;
  const owner = privateKeyToAccount(generatePrivateKey());
  let plan: api.SetupKernelPlan;
  beforeAll(async () => {
    s = await startForkStack();
  }, 240_000);
  afterAll(() => s?.stop());

  it("plans one UserOp for a counterfactual Kernel v3.1; the hash matches the EntryPoint's", async () => {
    const r = await call<api.SetupKernelPlan>(s.gateway, "POST", "/api/setup/kernel", { owner: owner.address });
    expect(r.status).toBe(200);
    plan = api.SetupKernelPlan.parse(r.json);
    console.log(`kernel ${plan.kernel}; steps:\n  ${plan.steps.join("\n  ")}`);
    expect(plan.deployed).toBe(false);
    expect(await client.getCode({ address: plan.kernel as Hex })).toBeUndefined();
    const onchain = await client.readContract({ address: ENTRY_POINT, abi: entryPointAbi, functionName: "getUserOpHash", args: [pack(plan.userOp as unknown as UserOpJson)] });
    expect(onchain).toBe(plan.userOpHash);
  });

  it("the owner signs (personal_sign) and the gateway relays handleOps from the ops key", async () => {
    const signature = await owner.signMessage({ message: { raw: plan.userOpHash as Hex } });
    const t0 = performance.now();
    const r = await call<api.TxResult>(s.gateway, "POST", "/api/setup/kernel/submit", { userOp: plan.userOp, signature });
    expect(r.status).toBe(200);
    const tx = api.TxResult.parse(r.json);
    console.log(`handleOps ${tx.tx}: ${tx.status}, ${tx.gasUsed} gas, ${Math.round(performance.now() - t0)} ms`);
    expect(tx.status).toBe("sequenced");
    const rec = await client.getTransactionReceipt({ hash: tx.tx as Hex });
    expect(getAddress(rec.from)).toBe(s.ops.address);
    expect(rec.type).toBe("legacy");
    const kernel = plan.kernel as Hex;
    expect(await client.getCode({ address: kernel })).toMatch(/^0x.+/);
    expect(await client.readContract({ address: kernel, abi: kernelAbi, functionName: "isModuleInstalled", args: [2n, s.ctx.dep.KernelDelegationManager, "0x"] })).toBe(true);
    expect(await client.readContract({ address: s.ctx.breakerRegistry, abi: breakerRegistryAbi, functionName: "isGuardian", args: [kernel, owner.address] })).toBe(true);
    // the same plan again: the stored tx, no second broadcast
    const again = api.TxResult.parse((await call(s.gateway, "POST", "/api/setup/kernel/submit", { userOp: plan.userOp, signature })).json);
    expect(again.tx).toBe(tx.tx);
  });

  it("asking again for a set-up owner is a plain 409", async () => {
    const r = await call<{ error: string; kernel: string }>(s.gateway, "POST", "/api/setup/kernel", { owner: owner.address });
    expect(r.status).toBe(409);
    expect(r.json.kernel).toBe(plan.kernel);
  });

  it("the new treasury works: funded, the owner signs a root grant, an agent pays MarketData over x402", async () => {
    const kernel = getAddress(plan.kernel);
    dealTusd8(kernel, "1");
    const agent = privateKeyToAccount(generatePrivateKey());
    const root = await grantRoot(s.ctx, { treasury: kernel, owner, delegate: agent.address, cap: 50_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86_400) });
    const paid = await payX402(s.ctx, `${VENDORS}/marketdata/report?topic=${encodeURIComponent("my own treasury")}`, { chain: [root], signer: agent });
    console.log(`own-treasury payment: ${paid.ok ? paid.tx : paid.reason}`);
    expect(paid.ok).toBe(true);
  });

  it("a forged UserOp (not one of our plans) is refused before any gas is spent", async () => {
    const other = privateKeyToAccount(generatePrivateKey());
    const p = api.SetupKernelPlan.parse((await call(s.gateway, "POST", "/api/setup/kernel", { owner: other.address })).json);
    const forged = { ...p.userOp, callData: "0xdeadbeef" };
    const r = await call<{ error: string }>(s.gateway, "POST", "/api/setup/kernel/submit", { userOp: forged, signature: await other.sign({ hash: p.userOpHash as Hex }) });
    expect(r.status).toBe(404);
    const bad = await call<{ error: string }>(s.gateway, "POST", "/api/setup/kernel/submit", { userOp: p.userOp, signature: await owner.sign({ hash: p.userOpHash as Hex }) });
    expect(bad.status).toBe(403);
  });
});
