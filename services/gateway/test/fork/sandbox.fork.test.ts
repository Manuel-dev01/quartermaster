/**
 * Judge sandbox, end to end on the fork: the bootstrap script signs the issuer's root grant with qm-cfo (cast), the
 * gateway issues a session to a fresh browser key, the key pays MarketData over x402 with the browser SDK entry
 * (browser → vendor → facilitator, gas paid by the facilitator's relayer), the gateway reports the spend, then a
 * console kill (qm-guardian through the signer's /sign-tx) freezes the session and the next payment is refused.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeFunctionData, erc20Abi, getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import * as api from "@quartermaster/api";
import { breakerRegistryAbi, payX402 } from "@quartermaster/sdk/browser";
import { delegationHash } from "@quartermaster/x402-aevum";
import { delegationFromJson } from "../../src";
import { REPO, TREASURY } from "../helpers";
import { FAC, FORK_RPC, SIGNER_TOKEN, VENDORS, call, client, dealTusd8, startForkStack, testClient, unavailable } from "./env";

const skip = await unavailable();
if (skip) console.warn(`[gateway sandbox fork] skipped: ${skip}`);

describe.skipIf(Boolean(skip))("judge sandbox on the fork", () => {
  let s: Awaited<ReturnType<typeof startForkStack>>;
  const visitor = privateKeyToAccount(generatePrivateKey());
  let session: api.SandboxSession;
  let firstTx: Hex;

  beforeAll(async () => {
    s = await startForkStack();
    const bal = await client.readContract({ address: "0x456569838f1d43009A91ebA4263147Afd7233483", abi: erc20Abi, functionName: "balanceOf", args: [TREASURY] });
    if (bal < 200_000n) dealTusd8(TREASURY, "2");
    if (!(await client.readContract({ address: s.ctx.breakerRegistry, abi: breakerRegistryAbi, functionName: "isGuardian", args: [TREASURY, s.guardian.address] }))) {
      await testClient.impersonateAccount({ address: TREASURY });
      await testClient.setBalance({ address: TREASURY, value: 10n ** 19n });
      const { createWalletClient, http } = await import("viem");
      const w = createWalletClient({ transport: http(FORK_RPC) });
      const h = await w.sendTransaction({ account: TREASURY, chain: null, to: s.ctx.breakerRegistry, data: encodeFunctionData({ abi: breakerRegistryAbi, functionName: "setGuardian", args: [s.guardian.address, true] }) });
      await client.waitForTransactionReceipt({ hash: h });
      await testClient.stopImpersonatingAccount({ address: TREASURY });
    }
  }, 240_000);
  afterAll(() => s?.stop());

  it("the bootstrap script signs the issuer's root with qm-cfo (cast) and registers it with the signer", async () => {
    // async: the signer is served from this process, so a blocking exec would deadlock it
    const { stdout: out } = await promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/sandbox-bootstrap.ts", "--out", s.cfg.sandbox.rootFile], {
      cwd: resolve(REPO, "services/gateway"),
      env: { ...process.env, QM_RPC_URL: FORK_RPC, QM_SIGNER_URL: s.signerUrl, QM_SIGNER_TOKEN: SIGNER_TOKEN, QM_TREASURY: TREASURY, NODE_NO_WARNINGS: "1" },
      encoding: "utf8",
      timeout: 120_000,
    });
    console.log(out);
    expect(out).toMatch(/registered with the signer/);
    expect(out).toMatch(/At most 0.5 tUSD8 every 1 day/);
    expect(out).toContain(s.issuer.address);
  });

  it("POST /api/sandbox/session issues a 0.05 tUSD8 / 30 min redelegation from the issuer", async () => {
    const t0 = performance.now();
    const r = await call<api.SandboxSession>(s.gateway, "POST", "/api/sandbox/session", { address: visitor.address });
    expect(r.status).toBe(200);
    session = api.SandboxSession.parse(r.json);
    console.log(`session issued in ${Math.round(performance.now() - t0)} ms`);
    expect(session).toMatchObject({ address: visitor.address, cap: "50000", remaining: "50000", vendorsUrl: VENDORS, facilitatorUrl: FAC });
    expect(getAddress(String(session.chain[0]!.delegator))).toBe(s.issuer.address);
  });

  it("the visitor's key pays MarketData from the issued chain (browser SDK, x402 erc7710), and the gateway reports it", async () => {
    const chain = session.chain.map(delegationFromJson);
    const t0 = performance.now();
    const paid = await payX402(s.ctx, `${VENDORS}/marketdata/report?topic=${encodeURIComponent("judge sandbox")}`, { chain, signer: visitor });
    console.log(`payment: ${paid.ok ? `${paid.tx} in ${Math.round(performance.now() - t0)} ms` : paid.reason}`);
    expect(paid.ok).toBe(true);
    if (!paid.ok) return;
    firstTx = paid.tx;
    const rec = await client.getTransactionReceipt({ hash: paid.tx });
    expect(rec.status).toBe("success");
    console.log(`gas used ${rec.gasUsed}, tx from ${rec.from} (facilitator relayer ${s.relayer})`);
    expect(getAddress(rec.from)).toBe(s.relayer);
    const st = api.SandboxSession.parse((await call(s.gateway, "GET", `/api/sandbox/session/${visitor.address}`)).json);
    expect(st.remaining).toBe("40000");
    const tree = api.Tree.parse((await call(s.gateway, "GET", "/api/tree")).json);
    const node = tree.nodes.find((n) => n.delegate === visitor.address)!;
    expect(node).toMatchObject({ kind: "leaf", cap: "50000", spent: "10000", remaining: "40000", status: "active" });
    expect(tree.nodes.find((n) => n.id === node.parentId)).toMatchObject({ kind: "root", delegateLabel: "Judge sandbox issuer", spent: "10000" });
    if (paid.settlementId) {
      const set = api.Settlement.parse((await call(s.gateway, "GET", `/api/settlements/${encodeURIComponent(paid.settlementId)}`)).json);
      expect(set).toMatchObject({ status: expect.any(String), transaction: paid.tx });
    }
  });

  it("asking again returns the same live session (one per address)", async () => {
    const again = api.SandboxSession.parse((await call(s.gateway, "POST", "/api/sandbox/session", { address: visitor.address })).json);
    expect(again.chain[0]).toEqual(session.chain[0]);
    expect(again.remaining).toBe("40000");
  });

  it("a console kill (qm-guardian via the signer's /sign-tx) freezes the session; the next payment is refused", async () => {
    const hash = delegationHash(delegationFromJson(session.chain[0]!));
    const r = await call<api.TxResult>(s.gateway, "POST", "/api/kill", { action: "tripDelegation", delegationHash: hash, reason: "sandbox fork test" }, true);
    expect(r.status).toBe(200);
    const k = api.KillResult.parse(r.json);
    console.log(`kill tx ${k.tx} gas ${k.gasUsed}`);
    expect(k.status).toBe("sequenced");
    const rec = await client.getTransactionReceipt({ hash: k.tx as Hex });
    expect(getAddress(rec.from)).toBe(s.guardian.address);
    expect(rec.type).toBe("legacy");
    const paid = await payX402(s.ctx, `${VENDORS}/webresearch/brief?topic=after-kill`, { chain: session.chain.map(delegationFromJson), signer: visitor });
    expect(paid.ok).toBe(false);
    if (!paid.ok) expect(paid.reason).toMatch(/guardian has frozen this branch/);
    const tree = api.Tree.parse((await call(s.gateway, "GET", "/api/tree")).json);
    expect(tree.nodes.find((n) => n.delegate === visitor.address)).toMatchObject({ status: "frozen" });
    expect(firstTx).toMatch(/^0x/);
  });

  it("abuse: an unrelated tx target is refused by the signer, not just the gateway", async () => {
    const nonce = await client.getTransactionCount({ address: s.guardian.address });
    await expect(s.guardian.signTransaction({ type: "legacy", chainId: s.ctx.chainId, nonce, gasPrice: 10n ** 9n, gas: 60_000n, to: "0x456569838f1d43009A91ebA4263147Afd7233483", data: "0xa9059cbb" })).rejects.toThrow(/may only call BreakerRegistry/);
  });
});
