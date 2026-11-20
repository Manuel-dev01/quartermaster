import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import { recoverAddress, recoverTypedDataAddress, keccak256, toHex } from "viem";
import { redelegate, type QmContext } from "@quartermaster/sdk";
import { TUSD8, createErc7710Payment, delegationHash, delegationTypedData, signDelegationKernel, type Delegation, type PaymentRequirements } from "@quartermaster/x402-aevum";
import { createSignerApp, type DenialEvent } from "../src";
import { SignerRefusal, SignerUnavailable, remoteSigner, type RemoteSigner } from "../src/client";
import { watchtowerReporter } from "../src/reporter";
import { SignerStore } from "../src/store";
import { Vault } from "../src/vault";
import { CHAIN_ID, FACILITATOR, TREASURY, blockedBudget, dep, env, okBudget, rootGrant } from "./fixtures";

const dir = mkdtempSync(join(tmpdir(), "qm-signer-app-"));
const TOKEN = "test-token-all-agents-0123456789";
const RESEARCH_ONLY = "test-token-research-only-0123456789";
const reports: DenialEvent[] = [];
let budget = okBudget();
let url = "";
let server: ReturnType<typeof serve>;
let vault: Vault;
const ctx = { dep, chainId: CHAIN_ID } as QmContext;
let growth: RemoteSigner, research: RemoteSigner, cfo: RemoteSigner;
let root: Delegation, mid: Delegation;

const requirement = (amount: bigint): PaymentRequirements => ({
  scheme: "exact",
  network: `eip155:${CHAIN_ID}`,
  amount: amount.toString(),
  asset: TUSD8.address,
  payTo: "0xfD0f2b2D6F0396Ac8D2551bCA376C211f19d4c29",
  maxTimeoutSeconds: 120,
  extra: { assetTransferMethod: "erc7710", name: "tUSD8", version: "2", delegationManager: dep.KernelDelegationManager, delegate: FACILITATOR },
});
const pay = (amount: bigint, chain = [mid, root]) =>
  createErc7710Payment({ requirements: requirement(amount), parentChain: chain, leafSigner: research as never, deployment: dep, realm: TREASURY });

beforeAll(async () => {
  vault = await Vault.open(dir, Buffer.from("pw"), { scryptN: 2 ** 10 });
  vault.generate("growth");
  vault.generate("research");
  vault.generate("cfo", { kernelOwner: true });
  const store = new SignerStore();
  const app = createSignerApp({
    vault,
    store,
    env: { ...env, now: () => BigInt(Math.floor(Date.now() / 1000)) },
    policies: { research: { perPaymentLimit: 50_000n, allowRedelegation: false, ratePerMinute: 60, burst: 8 } },
    budgetOf: async () => budget,
    verifyDelegation: async (d) => d.signature !== "0xbad",
    tokens: [
      { token: TOKEN, agents: "*" },
      { token: RESEARCH_ONLY, agents: ["research"] },
    ],
    report: (e) => reports.push(e),
  });
  server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((r) => server.once("listening", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  [growth, research, cfo] = (await Promise.all(["growth", "research", "cfo"].map((n) => remoteSigner(url, TOKEN, n)))) as [RemoteSigner, RemoteSigner, RemoteSigner];
  // root grant: treasury → growth, "signed" by the treasury elsewhere and registered with the signer
  const r = rootGrant({ expiresAt: BigInt(Math.floor(Date.now() / 1000)) + 30n * 86_400n });
  root = { ...r, delegate: growth.address };
  await growth.registerDelegation(root);
});
afterAll(() => {
  server?.close();
  vault?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("signer API + remoteSigner", () => {
  it("health is open; everything else needs a valid token", async () => {
    expect(await (await fetch(`${url}/health`)).json()).toMatchObject({ ok: true, agents: 3, chainId: CHAIN_ID });
    expect((await fetch(`${url}/agents`)).status).toBe(401);
    expect((await fetch(`${url}/agents`, { headers: { authorization: "Bearer wrong-token-0123456789abcdef" } })).status).toBe(401);
    await expect(remoteSigner(url, "wrong-token-0123456789abcdef", "growth")).rejects.toBeInstanceOf(SignerUnavailable);
    await expect(remoteSigner(url, TOKEN, "nobody")).rejects.toThrow(/no agent "nobody"/);
    await expect(remoteSigner("http://127.0.0.1:1", TOKEN, "growth")).rejects.toThrow(/isn't reachable/);
  });

  it("scoped tokens see only their agents", async () => {
    const list = (await (await fetch(`${url}/agents`, { headers: { authorization: `Bearer ${RESEARCH_ONLY}` } })).json()) as { name: string }[];
    expect(list.map((a) => a.name)).toEqual(["research"]);
    await expect(remoteSigner(url, RESEARCH_ONLY, "growth")).rejects.toThrow(/can't use agent "growth"/);
    const r = await remoteSigner(url, RESEARCH_ONLY, "research");
    expect(r.address).toBe(research.address);
  });

  it("registration checks the delegator's signature", async () => {
    await expect(growth.registerDelegation({ ...rootGrant(), signature: "0xbad" })).rejects.toThrow(/signature isn't valid/);
  });

  it("the SDK's redelegate() signs through the remote signer, and the signature recovers to the agent", async () => {
    mid = await redelegate(ctx, { parent: root, signer: growth, delegate: research.address, cap: 1_000_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000)) + 86_400n, realm: TREASURY });
    const who = await recoverTypedDataAddress({ ...delegationTypedData(mid, CHAIN_ID, dep.KernelDelegationManager), signature: mid.signature });
    expect(who).toBe(growth.address);
    // the signer remembers what it signed, so research's children resolve
    const grants = await research.grants();
    expect(grants.map(delegationHash)).toEqual([delegationHash(mid)]);
  });

  it("createErc7710Payment signs an in-limit leaf remotely", async () => {
    const { leaf } = await pay(10_000n);
    expect(await recoverTypedDataAddress({ ...delegationTypedData(leaf, CHAIN_ID, dep.KernelDelegationManager), signature: leaf.signature })).toBe(research.address);
  });

  it("a refusal throws SignerRefusal with the plain-language reason, and is reported to the watchtower", async () => {
    const before = reports.length;
    const err = (await pay(60_000n).catch((e) => e)) as SignerRefusal;
    expect(err).toBeInstanceOf(SignerRefusal);
    expect(err.code).toBe("over-payment-limit");
    expect(err.reason).toMatch(/per-payment limit \(0.05 tUSD8\)/);
    expect(err.realm).toBe(TREASURY);
    expect(reports.length).toBe(before + 1);
    expect(reports.at(-1)).toMatchObject({ agent: research.address, agentName: "research", code: "over-payment-limit", source: "signer", kind: "denied", realm: TREASURY, delegationHash: err.delegationHash });
  });

  it("policy overrides apply per agent (research may not redelegate)", async () => {
    const e = (await redelegate(ctx, { parent: mid, signer: research, delegate: FACILITATOR.replace(/.$/, "0") as `0x${string}`, cap: 1n, expiresAt: BigInt(Math.floor(Date.now() / 1000)) + 60n, realm: TREASURY }).catch((x) => x)) as SignerRefusal;
    expect(e.code).toBe("redelegation-not-allowed");
  });

  it("a blocked budget refuses (e.g. the agent was quarantined)", async () => {
    budget = blockedBudget("link 2: the paying agent is quarantined");
    const e = (await pay(10_000n).catch((x) => x)) as SignerRefusal;
    expect(e.code).toBe("budget-blocked");
    expect(e.reason).toMatch(/quarantined/);
    budget = okBudget();
  });

  it("raw hashes: Kernel owners only", async () => {
    const h = keccak256(toHex("some hash"));
    const sig = await cfo.sign({ hash: h });
    expect(await recoverAddress({ hash: h, signature: sig })).toBe(cfo.address);
    // the SDK's Kernel signing path works with the remote owner
    const d = await signDelegationKernel(cfo, { ...rootGrant(), delegate: growth.address }, CHAIN_ID, dep.KernelDelegationManager);
    expect(d.signature.slice(0, 4)).toBe("0x00");
    const e = (await research.sign({ hash: h }).catch((x) => x)) as SignerRefusal;
    expect(e).toBeInstanceOf(SignerRefusal);
    expect(e.code).toBe("not-kernel-owner");
    expect(reports.at(-1)).toMatchObject({ code: "not-kernel-owner", agent: research.address });
  });

  it("non-delegation typed data is refused client-side and server-side", async () => {
    await expect(research.signTypedData({ domain: {}, types: { X: [{ name: "a", type: "uint256" }] }, primaryType: "X", message: { a: 1n } } as never)).rejects.toThrow(/only signs ERC-7710/);
    const res = await fetch(`${url}/agents/research/sign-delegation`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ typedData: { primaryType: "TransferWithAuthorization", domain: {}, message: {} } }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ refused: true, code: "bad-request" });
  });

  it("rate limit per agent: a runaway loop is refused and reported", async () => {
    const codes: string[] = [];
    for (let i = 0; i < 12; i++) codes.push(await pay(10_000n).then(() => "signed", (e: SignerRefusal) => e.code));
    expect(codes).toContain("rate-limited");
    expect(reports.some((r) => r.code === "rate-limited" && r.realm === TREASURY)).toBe(true);
  });

  it("the audit log records signatures and refusals", async () => {
    const rows = (await (await fetch(`${url}/audit?agent=research&limit=200`, { headers: { authorization: `Bearer ${TOKEN}` } })).json()) as { outcome: string; code: string | null }[];
    expect(rows.some((r) => r.outcome === "signed")).toBe(true);
    expect(rows.filter((r) => r.outcome === "refused").map((r) => r.code)).toEqual(expect.arrayContaining(["over-payment-limit", "budget-blocked", "rate-limited", "not-kernel-owner"]));
  });
});

describe("watchtower reporter", () => {
  it("posts with the bearer token, queues while the watchtower is down, and retries", async () => {
    const seen: { auth: string | null; body: DenialEvent }[] = [];
    let up = false;
    const fake = (async (_u: string, init: RequestInit) => {
      if (!up) throw new Error("ECONNREFUSED");
      seen.push({ auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
      return new Response("{}", { status: 202 });
    }) as unknown as typeof fetch;
    const rep = watchtowerReporter({ url: "http://wt.local", token: "wt-token", fetch: fake });
    const e = (i: number): DenialEvent => ({ agent: research.address, reason: `r${i}`, source: "signer", at: new Date().toISOString() });
    rep(e(1));
    await rep.flush();
    expect(rep.pending()).toBe(1);
    up = true;
    rep(e(2));
    await rep.flush();
    expect(rep.pending()).toBe(0);
    expect(seen.map((s) => s.body.reason)).toEqual(["r1", "r2"]);
    expect(seen[0]!.auth).toBe("Bearer wt-token");
  });
});

