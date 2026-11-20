/**
 * End to end on a disposable Aevum fork (`bash scripts/fork-stack.sh up 12`): the real facilitator and vendors,
 * the Aevum treasury 0xC193…5A68 (qm-guardian is its guardian), and the qm-* keystores read by path inside the
 * signer vault / guardian loader only.
 *
 *   CFO (vault, Kernel owner) ──root──▶ Growth (vault, qm-agent-growth) ──mid──▶ Research (vault, fresh key)
 *
 * 1. Research pays MarketData over x402 through the remote signer (signed by the vault, settled on the fork).
 * 2. Research holds one more valid single-use leaf, unsubmitted.
 * 3. Research asks for 3 over-limit payments: the signer refuses each and reports it; the watchtower trips at 3 and
 *    qm-guardian sends a real quarantineAgent transaction.
 * 4. The next redemption is refused on chain: the held leaf fails the facilitator's simulation and a mined
 *    redeemDelegations reverts with CircuitBreakerEnforcer:delegator-quarantined. The signer refuses new leaves too.
 *
 * Env: FORK_RPC (http://127.0.0.1:8572), QM_FACILITATOR_URL (:8412), QM_VENDORS_URL (:4112).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import { createPublicClient, createTestClient, createWalletClient, decodeEventLog, encodeFunctionData, getAddress, http, type Address, type Hex, type PublicClient } from "viem";
import { breakerRegistryAbi, checkPayee, createContext, getBudget, grantRoot, payX402, redelegate, type QmContext } from "@quartermaster/sdk";
import {
  SINGLE_DEFAULT_MODE,
  caveatArgs,
  createErc7710Payment,
  delegationManagerAbi,
  readPaymentRequired,
  revertReason,
  selectRequirement,
  transferExecution,
  type PaymentPayload,
  type PaymentRequirements,
} from "@quartermaster/x402-aevum";
import { SignerRefusal, SignerStore, Vault, budgetFrom, createSignerApp, delegationVerifier, remoteSigner, watchtowerReporter, type RemoteSigner } from "@quartermaster/signer";
import { AlertStore, Guardian, Watchtower, createWatchtowerApp, loadGuardianKey, readWatchtowerConfig, type Alert } from "../src";

const here = fileURLToPath(new URL(".", import.meta.url));
const REPO = resolve(here, "../../..");
const FORK_RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8572";
const FAC = (process.env.QM_FACILITATOR_URL ?? "http://127.0.0.1:8412").replace(/\/$/, "");
const VENDORS = (process.env.QM_VENDORS_URL ?? "http://127.0.0.1:4112").replace(/\/$/, "");
const TREASURY = getAddress(JSON.parse(readFileSync(resolve(REPO, "docs/evidence/g1-44005-a.json"), "utf8")).treasury as string);
const DEPLOYMENTS = JSON.parse(readFileSync(resolve(REPO, "deployments/44005.json"), "utf8")) as Record<string, unknown>;
const ks = (n: string) => [resolve(REPO, ".secrets/keystores", n), resolve(REPO, ".secrets", `${n}.pw`)] as const;
const MASTER_MINTER: Address = "0x4d4b7031D35B74215bebe33F6AF6e682Ea99d0b1";
const SIG_TOKEN = "fork-test-signer-token-0123456789";
const WT_TOKEN = "fork-test-watchtower-token-0123456789";
const PER_PAYMENT_LIMIT = 20_000n; // 0.02 tUSD8; MarketData charges 0.01

const client = createPublicClient({ transport: http(FORK_RPC, { retryCount: 0 }) }) as PublicClient;
const test = createTestClient({ mode: "anvil", transport: http(FORK_RPC) });
const wallet = createWalletClient({ transport: http(FORK_RPC) });

async function available(): Promise<string | undefined> {
  try {
    if ((await client.getChainId()) !== 440050) return "FORK_RPC isn't the local Aevum fork (440050)";
  } catch {
    return `no fork at ${FORK_RPC}`;
  }
  for (const u of [FAC, VENDORS]) if (!(await fetch(`${u}/health`).then((r) => r.ok).catch(() => false))) return `${u} isn't up`;
  for (const n of ["qm-cfo", "qm-agent-growth", "qm-guardian"]) if (!ks(n).every((p) => existsSync(p))) return `keystore ${n} missing`;
  return undefined;
}
const skip = await available();
if (skip) console.warn(`[watchtower fork] skipped: ${skip}`);

/** Impersonated legacy tx on the fork; returns the receipt without throwing on revert. */
async function sendAs(from: Address, to: Address, data: Hex, gas = 3_000_000n) {
  if ((await client.getChainId()) !== 440050) throw new Error("not the fork");
  await test.impersonateAccount({ address: from });
  await test.setBalance({ address: from, value: 10n ** 20n });
  const hash = await wallet.sendTransaction({ account: from, chain: null, to, data, type: "legacy", gasPrice: await client.getGasPrice(), gas });
  await test.stopImpersonatingAccount({ address: from });
  return client.waitForTransactionReceipt({ hash });
}

async function mintTusd8(to: Address, atomic: bigint) {
  const abi = [
    { type: "function", name: "configureMinter", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
    { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  ] as const;
  const t = getAddress(DEPLOYMENTS.tUSD8 as string);
  await sendAs(MASTER_MINTER, t, encodeFunctionData({ abi, functionName: "configureMinter", args: [MASTER_MINTER, 10n ** 15n] }));
  const r = await sendAs(MASTER_MINTER, t, encodeFunctionData({ abi, functionName: "mint", args: [to, atomic] }));
  if (r.status !== "success") throw new Error("mint reverted");
}

describe.skipIf(Boolean(skip))("watchtower on the fork: N denials → quarantineAgent by qm-guardian → refused on chain", () => {
  const dir = mkdtempSync(join(tmpdir(), "qm-wt-fork-"));
  let ctx: QmContext;
  let vault: Vault;
  let wt: Watchtower;
  let guardian: Guardian;
  let report: ReturnType<typeof watchtowerReporter>;
  const servers: ReturnType<typeof serve>[] = [];
  let cfo: RemoteSigner, growth: RemoteSigner, research: RemoteSigner;
  let relayer: Address;
  let chain: Awaited<ReturnType<typeof redelegate>>[];
  let requirement: PaymentRequirements;
  let agentId: bigint;
  let held: PaymentPayload;
  let alert: Alert;
  let wtUrl = "";
  const url = `${VENDORS}/marketdata/report?topic=${encodeURIComponent("watchtower fork test")}`;

  const listen = async (fetchFn: (r: Request) => Response | Promise<Response>) => {
    const s = serve({ fetch: fetchFn, hostname: "127.0.0.1", port: 0 });
    await new Promise((r) => s.once("listening", r));
    servers.push(s);
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  };

  beforeAll(async () => {
    ctx = await createContext({ rpcUrl: FORK_RPC, deployments: DEPLOYMENTS, client });
    relayer = getAddress(((await (await fetch(`${FAC}/health`)).json()) as { relayer: string }).relayer);

    // ---- guardian: qm-guardian, decrypted inside this process by path (never printed)
    const key = (await loadGuardianKey(readWatchtowerConfig({ QM_GUARDIAN_QM: "qm-guardian" }), ctx.chainId))!;
    await test.setBalance({ address: key.address, value: 10n ** 19n });
    guardian = new Guardian({ ctx, key, receiptTimeoutMs: 30_000 });
    expect(await guardian.isGuardian(TREASURY)).toBe(true);
    wt = new Watchtower({ store: new AlertStore(), rule: { threshold: 3, windowMs: 120_000 }, guardian, realms: [TREASURY], dep: ctx.dep, log: (e) => console.log(`[watchtower] ${e.msg}`, e.txHash ?? "") });
    wtUrl = await listen(createWatchtowerApp(wt, { tokens: [{ token: WT_TOKEN, source: "*" }] }).fetch);

    // ---- signer: a temp vault with qm-cfo (Kernel owner) and qm-agent-growth imported by path, research fresh
    vault = await Vault.open(join(dir, "vault"), Buffer.from("fork-test-master"), { scryptN: 2 ** 10 });
    await vault.importKeystore("cfo", ...ks("qm-cfo"), { kernelOwner: true, label: "qm-cfo" });
    await vault.importKeystore("growth", ...ks("qm-agent-growth"), { label: "qm-agent-growth" });
    vault.generate("research");
    report = watchtowerReporter({ url: wtUrl, token: WT_TOKEN });
    const sigUrl = await listen(
      createSignerApp({
        vault,
        store: new SignerStore(),
        env: { dep: ctx.dep, chainId: ctx.chainId, redeemers: [relayer] },
        policies: { research: { perPaymentLimit: PER_PAYMENT_LIMIT, allowRedelegation: false } },
        budgetOf: budgetFrom(ctx),
        verifyDelegation: delegationVerifier(ctx),
        tokens: [{ token: SIG_TOKEN, agents: "*" }],
        report,
      }).fetch,
    );
    [cfo, growth, research] = (await Promise.all(["cfo", "growth", "research"].map((n) => remoteSigner(sigUrl, SIG_TOKEN, n)))) as [RemoteSigner, RemoteSigner, RemoteSigner];
    expect(await client.readContract({ address: ctx.breakerRegistry, abi: breakerRegistryAbi, functionName: "isQuarantined", args: [TREASURY, research.address] })).toBe(false);

    // ---- budget tree, all signatures from the vault through the signer API
    await mintTusd8(TREASURY, 1_000_000n);
    const now = (await client.getBlock()).timestamp;
    const root = await grantRoot(ctx, { treasury: TREASURY, owner: cfo, delegate: growth.address, cap: 200_000n, expiresAt: now + 86_400n });
    await growth.registerDelegation(root); // ERC-1271 check against the real Kernel on the fork
    const mid = await redelegate(ctx, { parent: root, signer: growth, delegate: research.address, cap: 100_000n, expiresAt: now + 43_200n, realm: TREASURY });
    chain = [mid, root];
  });

  afterAll(() => {
    for (const s of servers) s.close();
    vault?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("before: Research pays MarketData over x402 through the remote signer", async () => {
    const r = await payX402(ctx, url, { chain, signer: research, realm: TREASURY, maxAmount: PER_PAYMENT_LIMIT });
    if (!r.ok) throw new Error(`payment failed at ${r.stage}: ${r.reason}`);
    expect(r.amount).toBe(10_000n);
    const rc = await client.getTransactionReceipt({ hash: r.tx });
    expect(rc.status).toBe("success");
    console.log(`[watchtower fork] paid 0.01 tUSD8 through the signer: ${r.tx} (gas ${rc.gasUsed})`);

    // hold one more valid leaf for later (signed now, never submitted)
    const pr = (await readPaymentRequired(await fetch(url)))!;
    requirement = selectRequirement(pr, { network: `eip155:${ctx.chainId}`, methods: ["erc7710"] })!;
    const payee = await checkPayee(ctx, requirement);
    if (!payee.ok) throw new Error(payee.reason);
    agentId = payee.agentId;
    held = (
      await createErc7710Payment({
        requirements: requirement,
        parentChain: chain,
        leafSigner: research as never,
        deployment: ctx.dep,
        realm: TREASURY,
        argsByEnforcer: { [ctx.dep.VerifiedPayeeEnforcer]: caveatArgs.erc8004AgentId(agentId) },
        resource: pr.resource,
      })
    ).payment;
    const v = (await (await fetch(`${FAC}/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x402Version: 2, paymentPayload: held, paymentRequirements: requirement }) })).json()) as { isValid: boolean };
    expect(v.isValid).toBe(true);
  });

  it("3 over-limit attempts are refused by the signer; the watchtower quarantines Research on chain", async () => {
    const greedy = { ...requirement, amount: "50000" };
    for (let i = 0; i < 3; i++) {
      const e = (await createErc7710Payment({ requirements: greedy, parentChain: chain, leafSigner: research as never, deployment: ctx.dep, realm: TREASURY }).catch((x) => x)) as SignerRefusal;
      expect(e).toBeInstanceOf(SignerRefusal);
      expect(e.code).toBe("over-payment-limit");
    }
    await report.flush();
    await wt.idle();
    const alerts = wt.o.store.alerts();
    expect(alerts).toHaveLength(1);
    alert = alerts[0]!;
    expect(alert).toMatchObject({ status: "sequenced", action: "quarantineAgent", agent: research.address, realm: TREASURY, agentName: "research" });
    expect(alert.trigger!.count).toBe(3);
    const rc = await client.getTransactionReceipt({ hash: alert.txHash! });
    expect(rc.status).toBe("success");
    expect(getAddress(rc.from)).toBe(guardian.address);
    expect(getAddress(rc.to!)).toBe(ctx.breakerRegistry);
    const tx = await client.getTransaction({ hash: alert.txHash! });
    expect(tx.type).toBe("legacy");
    const log = rc.logs.map((l) => { try { return decodeEventLog({ abi: breakerRegistryAbi, data: l.data, topics: l.topics }); } catch { return undefined; } }).find((x) => x?.eventName === "AgentQuarantined");
    expect(log?.args).toMatchObject({ realm: TREASURY, agent: research.address, by: guardian.address });
    expect(await client.readContract({ address: ctx.breakerRegistry, abi: breakerRegistryAbi, functionName: "isQuarantined", args: [TREASURY, research.address] })).toBe(true);
    console.log(`[watchtower fork] quarantineAgent by qm-guardian ${guardian.address}: ${alert.txHash} (gas ${rc.gasUsed}); reason "${(log?.args as { reason?: string })?.reason}"`);
  });

  it("after: the next redemption by Research is refused on chain (delegator-quarantined)", async () => {
    // the signer itself now refuses new leaves (getBudget sees the quarantine)
    const e = (await createErc7710Payment({ requirements: requirement, parentChain: chain, leafSigner: research as never, deployment: ctx.dep, realm: TREASURY }).catch((x) => x)) as SignerRefusal;
    expect(e).toBeInstanceOf(SignerRefusal);
    expect(e.code).toBe("budget-blocked");
    expect(e.reason).toMatch(/quarantined/);
    expect((await getBudget(ctx, chain)).spendable).toBe(false);

    // the leaf held from before: the facilitator's simulation refuses it
    const v = (await (await fetch(`${FAC}/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ x402Version: 2, paymentPayload: held, paymentRequirements: requirement }) })).json()) as { isValid: boolean; invalidReason?: string; invalidMessage?: string };
    expect(v.isValid).toBe(false);
    expect(`${v.invalidReason} ${v.invalidMessage}`).toMatch(/CircuitBreakerEnforcer:(delegator|redeemer)-quarantined/);

    // and a mined redemption from the facilitator's relayer address reverts
    const data = encodeFunctionData({
      abi: delegationManagerAbi,
      functionName: "redeemDelegations",
      args: [[(held.payload as { permissionContext: Hex }).permissionContext], [SINGLE_DEFAULT_MODE], [transferExecution(ctx.dep.tUSD8, getAddress(requirement.payTo), BigInt(requirement.amount))]],
    });
    const why = await client.call({ account: relayer, to: ctx.dep.KernelDelegationManager, data }).then(() => "no revert", (err) => revertReason(err) ?? String(err));
    expect(why).toMatch(/CircuitBreakerEnforcer:delegator-quarantined/);
    const rc = await sendAs(relayer, ctx.dep.KernelDelegationManager, data, 1_500_000n);
    expect(rc.status).toBe("reverted");
    console.log(`[watchtower fork] redemption after quarantine reverted on chain: ${rc.transactionHash} (${why})`);

    // the alert is readable over HTTP with the admin token (what the console proxies)
    const list = (await (await fetch(`${wtUrl}/alerts`, { headers: { authorization: `Bearer ${WT_TOKEN}` } })).json()) as Alert[];
    expect(list[0]).toMatchObject({ id: alert.id, txHash: alert.txHash, status: "sequenced" });
    expect((await fetch(`${wtUrl}/alerts`)).status).toBe(401);
  });
});
