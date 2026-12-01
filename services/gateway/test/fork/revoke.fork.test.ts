/**
 * Revoke from the console on the fork (additive `POST /api/revoke`):
 *   - a demo-treasury grant: one treasury UserOp (Kernel execute → DelegationManager.disableDelegation) that the CFO key
 *     (the Kernel's owner) signs and the ops key relays through EntryPoint.handleOps via the signer's /sign-tx;
 *   - a judge-sandbox session: the sandbox issuer key sends disableDelegation itself, a legacy tx under the shipped
 *     revoke-only tx policy (deploy/config/signer-policies.json).
 * After each, DM.disabledDelegations is true, the tree shows the node revoked with the tx, and the budget can't pay.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as api from "@quartermaster/api";
import { getBudget, grantRoot } from "@quartermaster/sdk";
import { delegationHash, delegationManagerAbi } from "@quartermaster/x402-aevum";
import { bootstrapSandbox, delegationFromJson, delegationToJson, ENTRY_POINT } from "../../src";
import { TREASURY } from "../helpers";
import { call, client, startForkStack, testClient, unavailable } from "./env";

const skip = await unavailable();
if (skip) console.warn(`[gateway revoke fork] skipped: ${skip}`);

describe.skipIf(Boolean(skip))("revoke on the fork", () => {
  let s: Awaited<ReturnType<typeof startForkStack>>;
  beforeAll(async () => {
    s = await startForkStack();
  }, 240_000);
  afterAll(() => s?.stop());

  const disabled = (hash: Hex) => client.readContract({ address: s.ctx.dep.KernelDelegationManager, abi: delegationManagerAbi, functionName: "disabledDelegations", args: [hash] }) as Promise<boolean>;
  const revoke = async (hash: Hex) => {
    const t0 = performance.now();
    const r = await call<api.TxResult>(s.gateway, "POST", "/api/revoke", { delegationHash: hash }, true);
    if (r.status !== 200) throw new Error(`revoke → ${r.status}: ${JSON.stringify(r.json)}`);
    const tx = api.RevokeResult.parse(r.json);
    console.log(`revoke ${hash.slice(0, 10)}…: ${tx.tx} ${tx.status}, ${tx.gasUsed} gas, ${Math.round(performance.now() - t0)} ms`);
    expect(tx.status).toBe("sequenced");
    return tx;
  };
  const node = async (hash: Hex) => api.Tree.parse((await call<api.Tree>(s.gateway, "GET", "/api/tree")).json).nodes.find((n) => n.id.toLowerCase() === hash.toLowerCase());

  it("needs the admin token", async () => {
    expect((await call(s.gateway, "POST", "/api/revoke", { delegationHash: generatePrivateKey() })).status).toBe(401);
  });

  it("a treasury grant: CFO-signed treasury UserOp, relayed by ops, disables it on chain", async () => {
    const agent = privateKeyToAccount(generatePrivateKey());
    const grant = await grantRoot(s.ctx, { treasury: TREASURY, owner: s.cfo, delegate: agent.address, cap: 100_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86_400) });
    const hash = delegationHash(grant);
    const reg = await call<unknown>(s.gateway, "POST", "/api/registry/delegations", { delegations: [delegationToJson(grant)], kind: "root", label: "Fork revoke test" }, true);
    expect(reg.status).toBe(200);
    expect(await node(hash)).toMatchObject({ status: "active", revokeBy: "treasury" });
    const tx = await revoke(hash);
    const rec = await client.getTransactionReceipt({ hash: tx.tx as Hex });
    expect(getAddress(rec.from)).toBe(s.ops.address);
    expect(getAddress(rec.to!)).toBe(getAddress(ENTRY_POINT));
    expect(rec.type).toBe("legacy");
    expect(await disabled(hash)).toBe(true);
    expect(await node(hash)).toMatchObject({ status: "revoked", revokedTx: tx.tx });
    expect((await getBudget(s.ctx, [grant])).blockedBy).toMatch(/revoked/);
    const again = await call<{ error: string }>(s.gateway, "POST", "/api/revoke", { delegationHash: hash }, true);
    expect(again.status).toBe(409);
  });

  it("a sandbox session: the issuer key sends disableDelegation itself under its tx policy", async () => {
    const root = await bootstrapSandbox(s.ctx, { treasury: TREASURY, owner: s.cfo, issuer: s.issuer.address, cap: 1_000_000n, perDay: 500_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400), payeePolicy: { minScore: 80, minCount: 1n, maxAge: 0 } });
    s.g.sandbox.setRoot({ delegation: root, issuer: s.issuer.address });
    const visitor = privateKeyToAccount(generatePrivateKey());
    const r = await call<api.SandboxSession>(s.gateway, "POST", "/api/sandbox/session", { address: visitor.address });
    expect(r.status).toBe(200);
    const session = api.SandboxSession.parse(r.json);
    const leaf = delegationFromJson(session.chain[0]);
    const hash = delegationHash(leaf);
    expect(await node(hash)).toMatchObject({ revokeBy: "issuer" });
    // the issuer pays its own gas: the lead funds it with a little tQDAY on Aevum
    await testClient.setBalance({ address: s.issuer.address, value: 10n ** 16n });
    const before = await client.getBalance({ address: s.issuer.address });
    const tx = await revoke(hash);
    const rec = await client.getTransactionReceipt({ hash: tx.tx as Hex });
    expect(getAddress(rec.from)).toBe(s.issuer.address);
    expect(getAddress(rec.to!)).toBe(getAddress(s.ctx.dep.KernelDelegationManager));
    expect(rec.type).toBe("legacy");
    console.log(`issuer revoke cost ${before - (await client.getBalance({ address: s.issuer.address }))} wei at ${rec.effectiveGasPrice} wei/gas`);
    expect(await disabled(hash)).toBe(true);
    expect(await node(hash)).toMatchObject({ status: "revoked", revokedTx: tx.tx });
    expect((await getBudget(s.ctx, session.chain.map(delegationFromJson))).spendable).toBe(false);
    // the root (and every other session) is untouched
    expect(await disabled(delegationHash(root))).toBe(false);
  });

  it("refuses a delegator whose key the gateway doesn't hold, in plain words", async () => {
    const agent = privateKeyToAccount(generatePrivateKey());
    const root = await grantRoot(s.ctx, { treasury: TREASURY, owner: s.cfo, delegate: agent.address, cap: 10_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86_400) });
    const { redelegate } = await import("@quartermaster/sdk");
    const child = await redelegate(s.ctx, { parent: root, signer: agent, delegate: privateKeyToAccount(generatePrivateKey()).address, cap: 5_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 3_600), realm: TREASURY });
    await call(s.gateway, "POST", "/api/registry/delegations", { delegations: [delegationToJson(root), delegationToJson(child)] }, true);
    const r = await call<{ error: string }>(s.gateway, "POST", "/api/revoke", { delegationHash: delegationHash(child) }, true);
    expect(r.status).toBe(403);
    expect(r.json.error).toMatch(/Only the delegator/);
  });
});
