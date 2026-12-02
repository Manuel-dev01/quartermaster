/**
 * Every gateway route against offline fixtures (fake chain, fake upstreams, a real signer on a temp vault), each
 * response checked against its @quartermaster/api schema.
 */
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { decodeAbiParameters, decodeFunctionData, getAddress, keccak256, parseEther, parseTransaction, recoverAddress, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import * as api from "@quartermaster/api";
import { grantRoot, newEngagementTerms, redelegate, type QmContext } from "@quartermaster/sdk";
import { delegationHash, delegationManagerAbi, kernelV31WrappedHash, type Delegation } from "@quartermaster/x402-aevum";
import { selectorOf, type RemoteSigner } from "@quartermaster/signer";
import { buildGateway, readGatewayConfig, bootstrapSandbox, writeSandboxRoot, delegationToJson, parseLine, toCsv, breakerResetAbi, ENTRY_POINT, entryPointAbi, kernelAbi, SANDBOX_PURPOSE } from "../src";
import { ApprovalStore, termsToJson } from "../../agents/src/approvals/store.js";
import { ADMIN, AGENTS, CHAIN_ID, FakeChain, RELAYER, SIGNER_TOKEN, TREASURY, WT_TOKEN, closeAll, fakeContext, startSigner, startUpstreams, tmp } from "./helpers";

const chain = new FakeChain();
const state = { receiptsUp: true, alerts: [] as unknown[], events: [] as unknown[], payments: [] as unknown[], receipts: [] as unknown[] };
const dir = tmp("qm-gw-app-");
let ctx: QmContext;
let g: Awaited<ReturnType<typeof buildGateway>>;
let cfo: RemoteSigner;
let base = "";
const growth = privateKeyToAccount(keccak256(toHex("gw-test:growth")));
const research = privateKeyToAccount(keccak256(toHex("gw-test:research")));
const translator = privateKeyToAccount(keccak256(toHex("gw-test:translator")));
let root: Delegation, mid: Delegation, tr: Delegation;
let llmAnswer: Record<string, unknown> = {};
const MARKETDATA = getAddress(AGENTS.marketdata!.wallet);

const req = async (method: string, path: string, body?: unknown, o: { admin?: boolean; headers?: Record<string, string> } = {}) => {
  const r = await g.app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(o.admin ? { authorization: `Bearer ${ADMIN}` } : {}), ...(o.headers ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: r.status, json: json as Record<string, unknown> & unknown[], text, headers: r.headers };
};
const ok = async <S extends z.ZodType>(schema: S, method: string, path: string, body?: unknown, o?: { admin?: boolean; headers?: Record<string, string> }) => {
  const r = await req(method, path, body, o);
  if (r.status >= 300) throw new Error(`${method} ${path} → ${r.status}: ${r.text}`);
  return schema.parse(r.json) as z.infer<S>;
};

const fakeLlm = {
  chat: {
    completions: {
      create: async () => ({ choices: [{ message: { tool_calls: [{ type: "function", function: { name: "propose_policy", arguments: JSON.stringify(llmAnswer) } }] } }] }),
    },
  },
};

beforeAll(async () => {
  ctx = await fakeContext(chain);
  const signer = await startSigner(ctx);
  cfo = signer.cfo;
  chain.treasuryOwner = cfo.address;
  const up = await startUpstreams(state);
  const rootFile = join(dir, "sandbox-root.json");
  const issuer = await (await import("@quartermaster/signer")).remoteSigner(signer.url, SIGNER_TOKEN, "sandbox");
  writeSandboxRoot(rootFile, ctx, await bootstrapSandbox(ctx, { treasury: TREASURY, owner: cfo, issuer: issuer.address, cap: 1_000_000n, perDay: 500_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 30 * 86_400), payeePolicy: { minScore: 80, minCount: 1n, maxAge: 0 } }), issuer.address);
  const cfg = readGatewayConfig({
    QM_RPC_URL: "http://fake",
    QM_TREASURY: TREASURY,
    QM_FACILITATOR_URL: up.facilitator,
    QM_VENDORS_URL: up.vendors,
    QM_INDEXER_URL: up.indexer,
    QM_RECEIPTS_URL: up.receipts,
    QM_WATCHTOWER_URL: up.watchtower,
    QM_WATCHTOWER_TOKEN: WT_TOKEN,
    QM_SIGNER_URL: signer.url,
    QM_SIGNER_TOKEN: SIGNER_TOKEN,
    QM_GATEWAY_ADMIN_TOKEN: ADMIN,
    QM_GATEWAY_DB: join(dir, "gateway.sqlite"),
    QM_APPROVALS_DB: join(dir, "approvals.sqlite"),
    QM_SANDBOX_ROOT_FILE: rootFile,
    QM_SANDBOX_IP_PER_HOUR: "3",
    QM_SANDBOX_DAILY_BUDGET: "150000",
    QM_GATEWAY_TREE_CACHE_MS: "0",
    QM_GATEWAY_ESCROW_GRACE_MS: "50",
    QM_GATEWAY_APPROVE_WAIT_MS: "5000",
    QM_GATEWAY_RUN_COOLDOWN_S: "2",
    QM_GATEWAY_POLICY_IP_PER_HOUR: "5",
  });
  g = await buildGateway(cfg, {
    client: chain.client(),
    llm: fakeLlm,
    loops: false,
    runCommand: (kind, o) => ({
      command: process.execPath,
      args: ["-e", `const l=["[${kind} t] [cfo] CFO grants Growth 0.50 tUSD8/week: signed (off-chain, free) (root 0x12…)","[${kind} t] [guardian] watchtower trips research's link: sequenced (3 denials) tx 0x${"cd".repeat(32)}","ok   Growth reported (done)","| table | row |","cases=${(o.cases ?? []).join(",")}"];let i=0;const t=setInterval(()=>{console.log(l[i++]);if(i===l.length){clearInterval(t);process.exit(0)}},30);`],
      cwd: process.cwd(),
      env: process.env,
    }),
  });
  base = "/api";
  // org tree: treasury → growth (root, by the CFO), growth → research, growth → translator (seen by the indexer)
  root = await grantRoot(ctx, { treasury: TREASURY, owner: cfo, delegate: growth.address, cap: 500_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400), period: { amount: 500_000n, periodSeconds: 604_800n } });
  mid = await redelegate(ctx, { parent: root, signer: growth, delegate: research.address, cap: 50_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86_400), realm: TREASURY });
  tr = await redelegate(ctx, { parent: root, signer: growth, delegate: translator.address, cap: 20_000n, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86_400), realm: TREASURY });
  g.labels.set(growth.address, "Growth agent");
  g.labels.set(research.address, "Research agent");
}, 60_000);
afterAll(() => {
  g?.close();
  closeAll();
});

describe("reads", () => {
  it("GET /api/health", async () => {
    const h = await ok(api.Health, "GET", `${base}/health`);
    expect(h).toMatchObject({ ok: true, chainId: CHAIN_ID });
    expect(h.services).toMatchObject({ rpc: true, facilitator: true, vendors: true, indexer: true, receipts: true, watchtower: true, signer: true });
  });

  it("GET /api/org", async () => {
    const o = await ok(api.Org, "GET", `${base}/org`);
    expect(o.treasury).toBe(TREASURY);
    expect(o.cfo).toBe(cfo.address);
    expect(o.facilitator.relayer).toBe(RELAYER);
    expect(o.contracts.KernelDelegationManager).toBeDefined();
    expect(o.agents.find((a) => a.name === "MarketData")).toMatchObject({ role: "vendor", agentId: "1" });
    expect(o.agents.some((a) => a.role === "gateway key" && a.name === "sandbox")).toBe(true);
  });

  it("GET /api/vendors: catalog plus the ERC-8004 check (ShadyData isn't verified)", async () => {
    const v = await ok(z.array(api.Vendor), "GET", `${base}/vendors`);
    expect(v.map((x) => [x.key, x.verified])).toEqual([["marketdata", true], ["webresearch", true], ["translator", true], ["shadydata", false]]);
    expect(v[3]!.verifiedReason).toMatch(/verified payee set/);
    // reputation is the registry's cached score (scores(agentId)); never scored → null
    expect(v[0]!.reputation).toEqual({ score: 92, reviews: 3, updatedAt: 1_763_600_000 });
    expect(v[3]!.reputation).toEqual({ score: 20, reviews: 1, updatedAt: 1_763_600_000 });
    expect(v[2]!.reputation).toBeNull();
  });

  it("vendor reputation is cached ~60 s, and a registry failure gives null rather than an error", async () => {
    chain.scores.set("1", { score: 50, count: 9, updatedAt: 1_763_700_000 });
    expect(await g.info.reputation("1")).toEqual({ score: 92, reviews: 3, updatedAt: 1_763_600_000 }); // cached
    chain.scoresDown = true;
    expect(await g.info.reputation("7")).toBeNull();
    chain.scoresDown = false;
    chain.scores.set("1", { score: 92, count: 3, updatedAt: 1_763_600_000 });
  });

  it("GET /api/tree: registry + indexer + approvals; spent and frozen come from the chain", async () => {
    await ok(api.RegisterDelegationsResult, "POST", `${base}/registry/delegations`, { delegations: [delegationToJson(root), delegationToJson(mid)] }, { admin: true });
    expect((await req("POST", `${base}/registry/delegations`, { delegations: [delegationToJson(root)] })).status).toBe(401);
    // the translator link arrives from the indexer (no signature), plus a payment leaf that must stay out of the tree
    const leaf = { ...delegationToJson(tr), delegate: RELAYER, authority: delegationHash(tr), caveats: [{ enforcer: ctx.dep.RedeemerEnforcer, terms: RELAYER, args: "0x" }] };
    state.events.push({ id: 1, args: { rootDelegator: TREASURY, delegation: { ...delegationToJson(tr), signature: undefined } } }, { id: 2, args: { rootDelegator: TREASURY, delegation: leaf } }, { id: 3, args: { rootDelegator: "0x00000000000000000000000000000000000000ff", delegation: delegationToJson(mid) } });
    chain.spent.set(delegationHash(root).toLowerCase(), 120_000n);
    chain.spent.set(delegationHash(mid).toLowerCase(), 30_000n);
    let t = await ok(api.Tree, "GET", `${base}/tree`);
    const by = (h: Hex) => t.nodes.find((n) => n.id.toLowerCase() === h.toLowerCase());
    expect(t.nodes.length).toBe(4); // sandbox root, growth, research, translator
    expect(by(delegationHash(root))).toMatchObject({ kind: "root", parentId: null, delegatorLabel: "Treasury", delegateLabel: "Growth agent", cap: "500000", spent: "120000", remaining: "380000", status: "active", period: { amount: "500000", seconds: 604800 } });
    expect(by(delegationHash(mid))).toMatchObject({ kind: "leaf", cap: "50000", spent: "30000", remaining: "20000", status: "active" });
    expect(by(delegationHash(tr))).toMatchObject({ kind: "leaf", remaining: "20000" });
    expect(by(delegationHash(root))!.caveats.join(" ")).toMatch(/Treasury \(0xC193…5A68\) lets Growth agent/);
    // Freeze Growth: the breaker trips the root; every child is frozen with its parent named
    chain.breaker.set(delegationHash(root).toLowerCase(), 2);
    t = await ok(api.Tree, "GET", `${base}/tree`);
    expect(by(delegationHash(root))).toMatchObject({ status: "frozen", remaining: "0" });
    expect(by(delegationHash(mid))!.statusReason).toMatch(/parent link .*guardian has frozen this branch/);
    chain.breaker.clear();
    chain.disabled.add(delegationHash(mid).toLowerCase());
    t = await ok(api.Tree, "GET", `${base}/tree`);
    expect(by(delegationHash(mid))).toMatchObject({ status: "revoked" });
    chain.disabled.clear();
  });

  it("GET /api/receipts: newest first with a cursor; falls back to the indexer; CSV export", async () => {
    const tx = (i: number) => `0x${i.toString(16).padStart(64, "0")}`;
    state.receipts = [1, 2, 3].map((i) => ({
      id: `r${i}`, seq: i, status: i === 1 ? "verified" : "sequenced", statusText: "text", txHash: tx(i), blockNumber: 10 + i, blockTimestamp: 1_800_000_000 + i, payer: TREASURY, agent: research.address,
      payee: MARKETDATA, amount: "10000", purpose: tx(99), authorityChain: [tx(7), tx(8)], explorerUrl: `https://explorer/tx/${tx(i)}`, signature: "0x1234",
    }));
    const p1 = await ok(api.ReceiptsPage, "GET", `${base}/receipts?limit=2`);
    expect(p1.items.map((r) => r.id)).toEqual(["r3", "r2"]);
    expect(p1.items[0]).toMatchObject({ agent: "Research agent", payeeLabel: "MarketData (ERC-8004 #1)", stage: "sequenced", signature: "0x1234" });
    expect(p1.cursor).toBe("2");
    const p2 = await ok(api.ReceiptsPage, "GET", `${base}/receipts?limit=2&cursor=${p1.cursor}`);
    expect(p2).toMatchObject({ items: [{ id: "r1", stage: "verified" }], cursor: null });
    // filters: a budget's payments (delegation in the chain) and specific txs; bad hashes are a 400
    expect((await ok(api.ReceiptsPage, "GET", `${base}/receipts?delegation=${tx(8)}`)).items.map((r) => r.id)).toEqual(["r3", "r2", "r1"]);
    expect((await ok(api.ReceiptsPage, "GET", `${base}/receipts?delegation=${tx(9)}`)).items).toEqual([]);
    expect((await ok(api.ReceiptsPage, "GET", `${base}/receipts?tx=${tx(1)},${tx(3)}`)).items.map((r) => r.id)).toEqual(["r3", "r1"]);
    expect((await req("GET", `${base}/receipts?delegation=0x12`)).status).toBe(400);
    expect((await req("GET", `${base}/receipts?tx=nope`)).status).toBe(400);
    const csv = await req("GET", `${base}/receipts/export.csv`);
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
    expect(csv.text).toContain("r1,verified");
    // receipts down: indexer payments instead (fresh service so the cache doesn't hide it)
    state.receiptsUp = false;
    state.payments = [{ id: 5, txHash: tx(5), blockNumber: 15, blockTimestamp: 1_800_000_005, realm: TREASURY, agent: research.address, payee: MARKETDATA, amount: "10000", purpose: null, authorityChain: [tx(7)], explorerUrl: "x" }];
    const { ReceiptsService } = await import("../src/receipts");
    const fallback = new ReceiptsService({ receiptsUrl: (g.info as unknown as { d: { receiptsUrl: string } }).d.receiptsUrl, indexerUrl: (g.info as unknown as { d: { indexerUrl: string } }).d.indexerUrl, labels: g.labels, explorerTx: "https://e/tx/" });
    const p = api.ReceiptsPage.parse(await fallback.page(10));
    expect(p.items[0]).toMatchObject({ id: "indexer:5", stage: "sequenced", signature: null });
    expect(await fallback.csv()).toMatch(/^receipt_id,status/);
    state.receiptsUp = true;
    expect(toCsv(["a"], [["=1+1"], ['x,"y"']])).toBe("a\r\n'=1+1\r\n\"x,\"\"y\"\"\"\r\n");
  });

  it("GET /api/alerts (watchtower, proxied with the admin token)", async () => {
    state.alerts = [
      { id: "al-1", createdAt: "2026-11-20T10:00:00.000Z", realm: TREASURY, agent: research.address, agentName: "research", action: "quarantineAgent", message: "3 denials in 10 min: quarantined.", txHash: `0x${"ef".repeat(32)}`, status: "sequenced" },
      { id: "al-2", createdAt: "2026-11-20T10:01:00.000Z", realm: TREASURY, action: "tripDelegation", message: "tripped a link", status: "observed" },
    ];
    const a = await ok(z.array(api.Alert), "GET", `${base}/alerts`);
    expect(a[0]).toMatchObject({ action: "quarantine", agentLabel: "research", tx: `0x${"ef".repeat(32)}` });
    expect(a[1]).toMatchObject({ action: "trip", agent: TREASURY, tx: null, explorerUrl: null });
  });

  it("errors are ApiError bodies with a stable code; explorer links are null on the fork", async () => {
    const nf = await req("GET", `${base}/nope`);
    expect(api.ApiError.parse(nf.json)).toMatchObject({ code: "not_found" });
    const un = await req("POST", `${base}/kill`, { action: "tripRealm", reason: "x" });
    expect(api.ApiError.parse(un.json)).toMatchObject({ code: "unauthorized", error: expect.stringMatching(/admin token/) });
    const bad = await req("POST", `${base}/sandbox/session`, { address: "0x1" });
    expect(api.ApiError.parse(bad.json).code).toBe("bad_request");
    const o = await ok(api.Org, "GET", `${base}/org`);
    expect(o.explorer).toBeNull();
    expect(o.explorerNote).toMatch(/no block explorer/);
    const c = o.contracts;
    for (const k of ["ERC20TransferAmountEnforcer", "RedeemerEnforcer", "LimitedCallsEnforcer", "PurposeTagEnforcer", "CircuitBreakerEnforcer", "VerifiedPayeeEnforcer"]) expect(c[k], k).toMatch(/^0x/);
  });

  it("GET /api/settlements/:id (facilitator)", async () => {
    expect(await ok(api.Settlement, "GET", `${base}/settlements/${encodeURIComponent("erc7710:0xabc")}`)).toMatchObject({ status: "settled", finality: "virtual" });
    expect((await req("GET", `${base}/settlements/nope`)).status).toBe(404);
  });
});

describe("approvals", () => {
  let store: ApprovalStore;
  beforeAll(() => {
    store = new ApprovalStore(join(dir, "approvals.sqlite"));
  });
  afterAll(() => store.close());
  const x402 = (amount = "10000") =>
    store.enqueue({
      requester: "research",
      requesterAddress: research.address,
      summary: "Over Research's auto limit.",
      request: { kind: "x402", url: "http://v/marketdata/report", vendor: "MarketData", vendorAgentId: "1", payTo: MARKETDATA, amount, asset: "0x456569838f1d43009A91ebA4263147Afd7233483", network: `eip155:${CHAIN_ID}`, purpose: "report" },
    });

  it("GET lists them; approve needs the admin token; the CFO's single-use grant shows up in the tree", async () => {
    const r = x402();
    const list = await ok(z.array(api.Approval), "GET", `${base}/approvals`);
    expect(list[0]).toMatchObject({ id: r.id, kind: "payment", status: "pending", payee: MARKETDATA, payeeLabel: "MarketData", amount: "10000" });
    expect((await req("POST", `${base}/approvals/${r.id}/approve`, {})).status).toBe(401);
    const res = await ok(api.ApproveResult, "POST", `${base}/approvals/${r.id}/approve`, {}, { admin: true });
    expect(res.approval.status).toBe("approved");
    expect(res.delegationHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect((await req("POST", `${base}/approvals/${r.id}/approve`, {}, { admin: true })).status).toBe(409);
    const t = await ok(api.Tree, "GET", `${base}/tree`);
    expect(t.nodes.find((n) => n.id === res.delegationHash)).toMatchObject({ kind: "approval", cap: "10000", delegateLabel: expect.stringMatching(/CFO approval/) });
  });

  it("reject", async () => {
    const r = x402();
    expect((await req("POST", `${base}/approvals/${r.id}/reject`, { reason: "no" })).status).toBe(401);
    expect(await ok(api.Approval, "POST", `${base}/approvals/${r.id}/reject`, { reason: "not this week" }, { admin: true })).toMatchObject({ status: "rejected" });
  });

  it("own org: draft → the owner's signature → ERC-1271-checked approval; a stranger's signature is refused", async () => {
    const r = x402("9000");
    const dft = await ok(api.ApprovalDraft, "GET", `${base}/approvals/${r.id}/draft`);
    expect(dft).toMatchObject({ approvalId: r.id, kind: "payment", treasury: TREASURY });
    const stranger = privateKeyToAccount(keccak256(toHex("stranger")));
    const bad = await req("POST", `${base}/approvals/${r.id}/approve`, { draftId: dft.draftId, signature: await stranger.sign({ hash: dft.hash as Hex }) });
    expect(bad.status).toBe(403);
    // the owner here is the vault's cfo key: sign the draft's hash through the signer's raw-hash route (a wallet would)
    const res = await ok(api.ApproveResult, "POST", `${base}/approvals/${r.id}/approve`, { draftId: dft.draftId, signature: await cfo.sign({ hash: dft.hash as Hex }) });
    expect(res.approval.status).toBe("approved");
    expect(store.get(r.id)?.decidedBy).toMatch(/treasury owner/);
  });

  it("escrow: approved, nobody waiting → the gateway funds it from the ops key (fund() via /sign-tx)", async () => {
    const terms = await newEngagementTerms(ctx, { buyer: TREASURY, providerAgentId: 3n, amount: 30_000n, deadline: BigInt(Math.floor(Date.now() / 1000) + 7_200), validator: "0x00000000000000000000000000000000000000Aa", jobSpec: "translate" });
    const r = store.enqueue({ requester: "growth (MCP)", requesterAddress: growth.address, summary: "Requested over MCP.", request: { kind: "escrow", providerAgentId: "3", provider: "Translator", terms: termsToJson(terms), allowance: "20000", task: "translate" } });
    const before = chain.sent.length;
    const res = await ok(api.ApproveResult, "POST", `${base}/approvals/${r.id}/approve`, {}, { admin: true });
    expect(res.tx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(res.approval.status).toBe("used");
    const sent = chain.sent.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(getAddress(ctx.engagementEscrow!));
    expect(sent[0]!.data.slice(0, 10)).toBe(selectorOf("fund"));
    expect((await g.signers.get("ops")).address).toBe(sent[0]!.from);
  });

  it("escrow: a waiting runtime takes it first → the gateway doesn't fund", async () => {
    const terms = await newEngagementTerms(ctx, { buyer: TREASURY, providerAgentId: 3n, amount: 30_000n, deadline: BigInt(Math.floor(Date.now() / 1000) + 7_200), validator: "0x00000000000000000000000000000000000000Aa", jobSpec: "translate 2" });
    const r = store.enqueue({ requester: "growth", requesterAddress: growth.address, summary: "hire", request: { kind: "escrow", providerAgentId: "3", provider: "Translator", terms: termsToJson(terms), allowance: "20000", task: "t" } });
    const before = chain.sent.length;
    const waiting = store.waitForDecision(r.id, 5_000, 10).then((x) => x.status === "approved" && store.markUsed(r.id));
    const res = await ok(api.ApproveResult, "POST", `${base}/approvals/${r.id}/approve`, {}, { admin: true });
    await waiting;
    expect(res.tx).toBeNull();
    expect(chain.sent.length).toBe(before);
  });
});

describe("kill switches", () => {
  it("POST /api/kill: one guardian tx per action, through the signer's /sign-tx", async () => {
    expect((await req("POST", `${base}/kill`, { action: "tripRealm", reason: "x" })).status).toBe(401);
    const r = await ok(api.KillResult, "POST", `${base}/kill`, { action: "tripDelegation", delegationHash: delegationHash(root), reason: "Freeze Growth" }, { admin: true });
    expect(r).toMatchObject({ status: "sequenced", gasUsed: "51000" });
    const guardian = await g.signers.get("guardian");
    expect(chain.sent.at(-1)).toMatchObject({ from: guardian.address, to: getAddress(ctx.breakerRegistry) });
    await ok(api.KillResult, "POST", `${base}/kill`, { action: "quarantineAgent", agent: research.address, reason: "loop" }, { admin: true });
    chain.revertNext = "BreakerRegistry: not a guardian";
    const bad = await req("POST", `${base}/kill`, { action: "tripRealm", reason: "all" }, { admin: true });
    expect(bad.status).toBe(409);
    expect(String(bad.json.error)).toMatch(/would revert/);
    expect((await req("POST", `${base}/kill`, { action: "nuke" }, { admin: true })).status).toBe(400);
  });
});

describe("policy assistant", () => {
  it("text → PolicyPreview with deterministic plain lines and warnings; the parent's budget is checked", async () => {
    llmAnswer = { delegate_label: "Research agent", cap_tusd8: "0.05", period_amount_tusd8: "0.10", period_seconds: 86_400, expires_in_seconds: 86_400 * 30, max_per_payment_tusd8: "0.02", payees: "erc8004-verified", min_reputation: 40 };
    const p = await ok(api.PolicyPreview, "POST", `${base}/policy/preview`, { text: "Give research 5 cents for data vendors this month", parent: delegationHash(mid) });
    expect(p.policy).toMatchObject({ delegateLabel: "Research agent", cap: "50000", period: { amount: "100000", seconds: 86400 }, maxPerPayment: "20000", minReputation: 40 });
    expect(p.plain[0]).toMatch(/at most 0.05 tUSD8 in total/);
    const w = p.warnings.join(" | ");
    expect(w).toMatch(/per-period limit .* above the total cap/);
    expect(w).toMatch(/low-rated/);
    expect(w).toMatch(/above what the parent has left \(0.02 tUSD8\)/);
    expect(w).toMatch(/outlive its parent/);
  });

  it("refuses an answer without an amount, and a bad request", async () => {
    llmAnswer = { delegate_label: "", cap_tusd8: "", period_amount_tusd8: "", period_seconds: 0, expires_in_seconds: 10, max_per_payment_tusd8: "", payees: "erc8004-verified", min_reputation: 80 };
    expect((await req("POST", `${base}/policy/preview`, { text: "do something" })).status).toBe(422);
    llmAnswer = { nonsense: true };
    expect((await req("POST", `${base}/policy/preview`, { text: "do something" })).status).toBe(502);
    expect((await req("POST", `${base}/policy/preview`, { text: "x" })).status).toBe(400);
  });

  it("is rate-limited per IP", async () => {
    llmAnswer = { delegate_label: "A", cap_tusd8: "1", period_amount_tusd8: "", period_seconds: 0, expires_in_seconds: 3600, max_per_payment_tusd8: "", payees: "erc8004-verified", min_reputation: 80 };
    let last = 0;
    for (let i = 0; i < 4; i++) last = (await req("POST", `${base}/policy/preview`, { text: "one dollar for an hour" })).status;
    expect(last).toBe(429);
  });
});

describe("judge sandbox", () => {
  const visitor = privateKeyToAccount(keccak256(toHex("visitor-1"))).address;
  it("POST issues a capped 30-minute redelegation from the issuer; asking again returns the same session", async () => {
    const s = await ok(api.SandboxSession, "POST", `${base}/sandbox/session`, { address: visitor });
    expect(s).toMatchObject({ address: visitor, cap: "50000", remaining: "50000" });
    expect(s.chain).toHaveLength(2);
    expect(s.chain[0]).toMatchObject({ delegate: visitor });
    expect(s.chain[1]).toMatchObject({ delegator: TREASURY });
    expect(s.expiresAt - Math.floor(Date.now() / 1000)).toBeGreaterThan(1_790);
    const again = await ok(api.SandboxSession, "POST", `${base}/sandbox/session`, { address: visitor });
    expect(again.chain[0]).toEqual(s.chain[0]);
    const got = await ok(api.SandboxSession, "GET", `${base}/sandbox/session/${visitor}`);
    expect(got.chain[0]).toEqual(s.chain[0]);
    const t = await ok(api.Tree, "GET", `${base}/tree`);
    expect(t.nodes.find((n) => n.delegate === visitor)).toMatchObject({ kind: "leaf", delegatorLabel: "Sandbox issuer", delegateLabel: expect.stringMatching(/Sandbox visitor/) });
  });

  it("refuses the org's own addresses and contracts; 404 for unknown sessions", async () => {
    expect((await req("POST", `${base}/sandbox/session`, { address: TREASURY })).status).toBe(400);
    const c = privateKeyToAccount(keccak256(toHex("contract"))).address;
    chain.code.set(c.toLowerCase(), "0x6000");
    expect((await req("POST", `${base}/sandbox/session`, { address: c })).status).toBe(400);
    expect((await req("GET", `${base}/sandbox/session/${privateKeyToAccount(keccak256(toHex("nobody"))).address}`)).status).toBe(404);
    expect((await req("POST", `${base}/sandbox/session`, { address: "0x123" })).status).toBe(400);
  });

  it("daily budget and per-IP limits", async () => {
    const v = (i: number) => privateKeyToAccount(keccak256(toHex(`visitor-x${i}`))).address;
    expect((await req("POST", `${base}/sandbox/session`, { address: v(2) })).status).toBe(200); // 0.10 of 0.15 issued today
    const r = await req("POST", `${base}/sandbox/session`, { address: v(3) }); // would make 0.15+: over the daily budget
    expect(r.status).toBe(200);
    const over = await req("POST", `${base}/sandbox/session`, { address: v(4) });
    expect(over.status).toBe(429);
    expect(String(over.json.error)).toMatch(/per-IP|network|budget/);
  });
});

describe("setup wizard", () => {
  const owner = privateKeyToAccount(keccak256(toHex("setup-owner")));
  it("plan → the owner signs the userOpHash → submit relays handleOps from the ops key", async () => {
    const plan = await ok(api.SetupKernelPlan, "POST", `${base}/setup/kernel`, { owner: owner.address });
    expect(plan.deployed).toBe(false);
    expect(plan.userOp).toMatchObject({ sender: plan.kernel, maxFeePerGas: "0x0", factory: expect.stringMatching(/^0x/) });
    expect(plan.steps.join(" ")).toMatch(/DelegationManager/);
    expect((await req("POST", `${base}/setup/kernel/submit`, { userOp: plan.userOp, signature: await privateKeyToAccount(keccak256(toHex("x"))).sign({ hash: plan.userOpHash as Hex }) })).status).toBe(403);
    const tx = await ok(api.TxResult, "POST", `${base}/setup/kernel/submit`, { userOp: plan.userOp, signature: await owner.signMessage({ message: { raw: plan.userOpHash as Hex } }) });
    expect(tx.status).toBe("sequenced");
    expect(chain.sent.at(-1)!.to).toBe("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
    // idempotent: the same plan returns the same tx
    expect((await ok(api.TxResult, "POST", `${base}/setup/kernel/submit`, { userOp: plan.userOp, signature: await owner.sign({ hash: plan.userOpHash as Hex }) })).tx).toBe(tx.tx);
  });

  it("relays only plans it built", async () => {
    const plan = await ok(api.SetupKernelPlan, "POST", `${base}/setup/kernel`, { owner: owner.address, initialGrant: { delegateLabel: "Growth", cap: "5000000", period: null, expiresInSeconds: 86_400, maxPerPayment: null, payees: "erc8004-verified", minReputation: 80 } });
    expect(plan.steps.at(-1)).toMatch(/first budget: Growth, up to 5 tUSD8/);
    const forged = { ...plan.userOp, callData: "0xdeadbeef" };
    expect((await req("POST", `${base}/setup/kernel/submit`, { userOp: forged, signature: await owner.sign({ hash: plan.userOpHash as Hex }) })).status).toBe(404);
  });
});

describe("background runs", () => {
  it("one at a time, SSE events with resume, then a cooldown", async () => {
    expect((await req("POST", `${base}/showcase/run`)).status).toBe(401);
    const s = await ok(api.RunStarted, "POST", `${base}/showcase/run`, undefined, { admin: true });
    expect((await req("POST", `${base}/redteam/run`, {}, { admin: true })).status).toBe(409);
    const res = await g.app.request(s.eventsUrl);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const text = await res.text();
    expect(text).not.toMatch(/^event:/m); // unnamed (default) events
    expect(text).toMatch(/^id: 1$/m);
    const events = text
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => api.RunEvent.parse(JSON.parse(l.slice(6))));
    expect(events.at(-1)).toMatchObject({ done: true, pass: true });
    expect(events.find((e) => e.actor === "cfo")).toMatchObject({ step: "CFO grants Growth 0.50 tUSD8/week", status: "signed (off-chain, free)" });
    expect(events.find((e) => e.actor === "guardian")).toMatchObject({ tx: `0x${"cd".repeat(32)}`, explorerUrl: null });
    expect(events.find((e) => e.actor === "check")).toMatchObject({ step: "Growth reported", status: "ok" });
    expect(events.some((e) => e.step.includes("table"))).toBe(false);
    const resumed = await (await g.app.request(s.eventsUrl, { headers: { "last-event-id": String(events.at(-2)!.seq) } })).text();
    expect(resumed.split("\n").filter((l) => l.startsWith("data: "))).toHaveLength(1);
    expect((await req("POST", `${base}/redteam/run`, {}, { admin: true })).status).toBe(429);
    await new Promise((r) => setTimeout(r, 2_100));
    const rt = await ok(api.RunStarted, "POST", `${base}/redteam/run`, { cases: ["injection", "replay"] }, { admin: true });
    const t2 = await (await g.app.request(rt.eventsUrl)).text();
    expect(t2).toContain("cases=injection,replay");
    expect((await req("GET", `${base}/runs/run-nope/events`)).status).toBe(404);
  });

  it("rejects case ids that aren't ids", async () => {
    await new Promise((r) => setTimeout(r, 2_100));
    expect((await req("POST", `${base}/redteam/run`, { cases: ["1; rm -rf /"] }, { admin: true })).status).toBe(400);
  });

  it("parses runner output lines", () => {
    expect(parseLine("redteam", "[redteam] ── injection: Prompt injection")).toMatchObject({ actor: "redteam", step: "injection", status: "running" });
    expect(parseLine("redteam", "[redteam]    ✓ [chain] compromised redeem: payee-not-verified (tx 0x" + "ab".repeat(32) + " reverted)")).toMatchObject({ actor: "chain", status: "blocked", tx: `0x${"ab".repeat(32)}` });
    expect(parseLine("redteam", "[redteam] BLOCKED  injection  refused")).toMatchObject({ step: "injection", status: "blocked" });
    expect(parseLine("showcase", "[showcase x] ALERT (critical) research: frozen tx 0x" + "12".repeat(32))).toMatchObject({ actor: "research", step: "alert", status: "critical" });
    expect(parseLine("showcase", "| 1 | a |")).toBeUndefined();
  });
});

describe("broadcast guard", () => {
  it("refuses Aevum broadcasts unless QM_GATEWAY_LIVE=1", async () => {
    const { assertCanBroadcast } = await import("../src/chain");
    expect(() => assertCanBroadcast(44005, false, "Kill")).toThrow(/isn't allowed to broadcast/);
    expect(() => assertCanBroadcast(44005, true, "Kill")).not.toThrow();
    expect(() => assertCanBroadcast(440050, false, "Kill")).not.toThrow();
  });
  it("unused helper import guard", () => {
    expect(parseEther("1")).toBe(10n ** 18n);
    expect(kernelV31WrappedHash(`0x${"00".repeat(32)}`, TREASURY as Address, CHAIN_ID)).toMatch(/^0x/);
  });
});

describe("console additions (stats, purposes, lineage, breaker info, kill undo)", () => {
  it("GET /api/tree names the stop that blocks a node (breaker code, link, agent)", async () => {
    chain.breaker.set(delegationHash(root).toLowerCase(), 2);
    let t = await ok(api.Tree, "GET", `${base}/tree`);
    const by = (h: Hex) => t.nodes.find((n) => n.id.toLowerCase() === h.toLowerCase())!;
    expect(by(delegationHash(root)).breaker).toEqual({ code: 2, link: delegationHash(root), agent: null });
    expect(by(delegationHash(mid)).breaker).toEqual({ code: 2, link: delegationHash(root), agent: null });
    chain.breaker.clear();
    chain.breaker.set(delegationHash(mid).toLowerCase(), 4);
    t = await ok(api.Tree, "GET", `${base}/tree`);
    expect(by(delegationHash(mid))).toMatchObject({ status: "quarantined", breaker: { code: 4, link: delegationHash(mid), agent: research.address } });
    expect(by(delegationHash(root)).breaker).toBeNull();
    chain.breaker.clear();
  });

  it("GET /api/stats, purposeText on receipts and GET /api/receipts/:id/lineage", async () => {
    const sandboxRoot = g.registry.all().find((e) => e.label === "Judge sandbox issuer")!.hash;
    const now = Math.floor(Date.now() / 1000);
    const tx = (i: number) => `0x${i.toString(16).padStart(64, "0")}`;
    state.receipts = [
      { id: "s1", seq: 11, status: "sequenced", statusText: "t", txHash: tx(11), blockNumber: 1, blockTimestamp: now - 60, payer: TREASURY, agent: research.address, payee: MARKETDATA, amount: "10000", purpose: tx(98), authorityChain: [tx(50), sandboxRoot], explorerUrl: "e", signature: "0x12" },
      { id: "s2", seq: 12, status: "verified", statusText: "t", txHash: `0x${"cd".repeat(32)}`, blockNumber: 2, blockTimestamp: now - 30, payer: TREASURY, agent: research.address, payee: MARKETDATA, amount: "2500", purpose: null, authorityChain: [tx(51), delegationHash(mid), delegationHash(root)], explorerUrl: "e", signature: "0x12" },
      { id: "s3", seq: 13, status: "failed", statusText: "t", txHash: tx(13), blockNumber: 3, blockTimestamp: now - 20, payer: TREASURY, agent: growth.address, payee: MARKETDATA, amount: "90000", purpose: null, authorityChain: [tx(52)], explorerUrl: "e", signature: "0x12" },
    ];
    await new Promise((r) => setTimeout(r, 3_100)); // the receipts cache
    const page = await ok(api.ReceiptsPage, "GET", `${base}/receipts?limit=10`);
    const byId = (id: string) => page.items.find((r) => r.id === id)!;
    expect(byId("s1").purposeText).toBe(SANDBOX_PURPOSE);
    // the background-runs test printed tx 0xcdcd… on the guardian's line
    expect(byId("s2").purposeText).toMatch(/^Showcase run: guardian /);
    expect(byId("s3").purposeText).toBeNull();
    const s = await ok(api.Stats, "GET", `${base}/stats?tzOffset=-60`);
    expect(s.week).toEqual({ spent: "12500", payments: 2 });
    expect(s.failedWeek).toBe(1);
    expect(s.byAgent[0]).toMatchObject({ agent: "Research agent", spentWeek: "12500", paymentsWeek: 2 });
    expect(s.pendingApprovals).toBe((await ok(z.array(api.Approval), "GET", `${base}/approvals`)).filter((a) => a.status === "pending").length);
    const l = await ok(api.Lineage, "GET", `${base}/receipts/s2/lineage`);
    expect(l.hops.map((h) => [h.known, h.kind])).toEqual([[false, "leaf"], [true, "grant"], [true, "root"]]);
    expect(l.hops[2]).toMatchObject({ delegatorLabel: "Treasury", delegateLabel: "Growth agent" });
    expect(l.hops[2]!.signature).toMatch(/^0x[0-9a-f]{130,}/i);
    expect(l.hops[2]!.caveats.length).toBeGreaterThan(0);
    expect((await req("GET", `${base}/receipts/nope/lineage`)).status).toBe(404);
  }, 15_000);

  it("POST /api/kill/reset: a treasury UserOp signed by the CFO, relayed by ops through handleOps", async () => {
    chain.code.set(TREASURY.toLowerCase(), "0x01");
    expect((await req("POST", `${base}/kill/reset`, { action: "resetRealm" })).status).toBe(401);
    expect((await req("POST", `${base}/kill/reset`, { action: "unfreezeEverything" }, { admin: true })).status).toBe(400);
    const ops = await g.signers.get("ops");
    const cases: [api.ResetRequest, string, unknown[]][] = [
      [{ action: "resetDelegation", delegationHash: delegationHash(root) }, "resetDelegation", [delegationHash(root)]],
      [{ action: "releaseAgent", agent: research.address }, "releaseAgent", [research.address]],
      [{ action: "resetRealm" }, "resetRealm", []],
    ];
    for (const [body, fn, args] of cases) {
      const r = await ok(api.ResetResult, "POST", `${base}/kill/reset`, body, { admin: true });
      expect(r.status).toBe("sequenced");
      const sent = chain.sent.at(-1)!;
      expect(sent).toMatchObject({ from: ops.address, to: getAddress(ENTRY_POINT) });
      const { args: hargs } = decodeFunctionData({ abi: entryPointAbi, data: sent.data });
      const op = (hargs![0] as unknown as Record<string, unknown>[])[0]!;
      expect(getAddress(op.sender as string)).toBe(TREASURY);
      // the CFO (treasury owner) signed the userOpHash raw
      const opHash = keccak256(
        (await import("viem")).encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }, { type: "bytes" }], [op.sender as Address, op.nonce as bigint, op.initCode as Hex, op.callData as Hex]),
      );
      expect(await recoverAddress({ hash: opHash, signature: op.signature as Hex })).toBe(cfo.address);
      // Kernel execute(batch) → one call to the BreakerRegistry
      const exec = decodeFunctionData({ abi: kernelAbi, data: op.callData as Hex });
      const [calls] = decodeAbiParameters([{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }], exec.args![1] as Hex);
      expect(calls).toHaveLength(1);
      expect(getAddress(calls[0]!.target)).toBe(getAddress(ctx.breakerRegistry));
      const inner = decodeFunctionData({ abi: breakerResetAbi, data: calls[0]!.callData });
      expect(inner.functionName).toBe(fn);
      expect(inner.args ?? []).toEqual(args);
    }
    chain.revertNext = "AA24 signature error";
    const bad = await req("POST", `${base}/kill/reset`, { action: "resetRealm" }, { admin: true });
    expect(bad.status).toBe(422);
    expect(String(bad.json.error)).toMatch(/Unfreezing the treasury would fail.*Nothing was sent/);
  });
});

describe("revoke (POST /api/revoke)", () => {
  it("the tree says who can revoke each link through the gateway", async () => {
    const t = await ok(api.Tree, "GET", `${base}/tree`);
    const by = (h: string) => t.nodes.find((n) => n.id.toLowerCase() === h.toLowerCase());
    expect(by(delegationHash(root))).toMatchObject({ revokeBy: "treasury", revokedTx: null, treasury: TREASURY });
    expect(by(delegationHash(mid))).toMatchObject({ revokeBy: null }); // growth's own key: not held by the gateway
    const session = t.nodes.find((n) => n.revokeBy === "issuer");
    expect(session?.delegateLabel).toMatch(/Sandbox visitor/);
  });

  it("guards: admin only, unknown hash, a delegator the gateway doesn't hold", async () => {
    expect((await req("POST", `${base}/revoke`, { delegationHash: delegationHash(root) })).status).toBe(401);
    expect((await req("POST", `${base}/revoke`, { delegationHash: "0x12" }, { admin: true })).status).toBe(400);
    const unknown = await req("POST", `${base}/revoke`, { delegationHash: keccak256(toHex("nope")) }, { admin: true });
    expect(unknown.status).toBe(404);
    expect(String(unknown.json.error)).toMatch(/doesn't know that delegation.*Nothing was sent/);
    const agent = await req("POST", `${base}/revoke`, { delegationHash: delegationHash(mid) }, { admin: true });
    expect(agent.status).toBe(403);
    expect(String(agent.json.error)).toMatch(/Only the delegator .* can revoke this budget/);
  });

  it("a treasury grant: one treasury UserOp (CFO signs, ops relays) calling DelegationManager.disableDelegation", async () => {
    chain.code.set(TREASURY.toLowerCase(), "0x01");
    const ops = await g.signers.get("ops");
    const n = chain.sent.length;
    const r = await ok(api.RevokeResult, "POST", `${base}/revoke`, { delegationHash: delegationHash(root) }, { admin: true });
    expect(r).toMatchObject({ status: "sequenced", explorerUrl: null });
    expect(chain.sent).toHaveLength(n + 1);
    const sent = chain.sent.at(-1)!;
    expect(sent).toMatchObject({ from: ops.address, to: getAddress(ENTRY_POINT) });
    const { args: hargs } = decodeFunctionData({ abi: entryPointAbi, data: sent.data });
    const op = (hargs![0] as unknown as Record<string, unknown>[])[0]!;
    expect(getAddress(op.sender as string)).toBe(TREASURY);
    const opHash = keccak256((await import("viem")).encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }, { type: "bytes" }], [op.sender as Address, op.nonce as bigint, op.initCode as Hex, op.callData as Hex]));
    expect(await recoverAddress({ hash: opHash, signature: op.signature as Hex })).toBe(cfo.address);
    const exec = decodeFunctionData({ abi: kernelAbi, data: op.callData as Hex });
    const [calls] = decodeAbiParameters([{ type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "callData", type: "bytes" }] }], exec.args![1] as Hex);
    expect(getAddress(calls[0]!.target)).toBe(getAddress(ctx.dep.KernelDelegationManager));
    const inner = decodeFunctionData({ abi: delegationManagerAbi, data: calls[0]!.callData });
    expect(inner.functionName).toBe("disableDelegation");
    expect(delegationHash(inner.args![0] as Delegation)).toBe(delegationHash(root));
    // the chain now reports it disabled: the tree shows the node (and its subtree) revoked, with the tx
    chain.disabled.add(delegationHash(root).toLowerCase());
    const t = await ok(api.Tree, "GET", `${base}/tree`);
    expect(t.nodes.find((x) => x.id === delegationHash(root))).toMatchObject({ status: "revoked", revokedTx: r.tx });
    expect(t.nodes.find((x) => x.id === delegationHash(mid))).toMatchObject({ status: "revoked", statusReason: expect.stringMatching(/parent link/) });
    const again = await req("POST", `${base}/revoke`, { delegationHash: delegationHash(root) }, { admin: true });
    expect(again.status).toBe(409);
    expect(String(again.json.error)).toMatch(/already revoked/);
    chain.disabled.delete(delegationHash(root).toLowerCase());
  });

  it("a sandbox session: the issuer key sends disableDelegation itself (a legacy tx under its tx policy)", async () => {
    const t = await ok(api.Tree, "GET", `${base}/tree`);
    const s = t.nodes.find((x) => x.revokeBy === "issuer")!;
    const issuer = await g.signers.get("issuer");
    const r = await ok(api.RevokeResult, "POST", `${base}/revoke`, { delegationHash: s.id }, { admin: true });
    expect(r.status).toBe("sequenced");
    const sent = chain.sent.at(-1)!;
    expect(sent).toMatchObject({ from: issuer.address, to: getAddress(ctx.dep.KernelDelegationManager) });
    const inner = decodeFunctionData({ abi: delegationManagerAbi, data: sent.data });
    expect(inner.functionName).toBe("disableDelegation");
    expect(delegationHash(inner.args![0] as Delegation).toLowerCase()).toBe(s.id.toLowerCase());
    expect(parseTransaction(sent.raw).type).toBe("legacy");
    chain.revertNext = "AlreadyDisabled()";
    const bad = await req("POST", `${base}/revoke`, { delegationHash: s.id }, { admin: true });
    expect(bad.status).toBe(422);
    expect(String(bad.json.error)).toMatch(/already revoked\. Nothing was sent/);
  });
});

describe("setup wizard: first budget (POST /api/setup/grant/draft, /api/setup/grant, GET /api/setup/treasury/:kernel)", () => {
  const owner = privateKeyToAccount(keccak256(toHex("gw-test:visitor-owner")));
  const stranger = privateKeyToAccount(keccak256(toHex("gw-test:stranger")));
  const agent = privateKeyToAccount(keccak256(toHex("gw-test:visitor-agent")));
  const KERNEL = getAddress(`0x${keccak256(toHex("gw-test:visitor-kernel")).slice(26)}`);
  const policy = { delegateLabel: "Research", cap: "1500000", period: { amount: "50000", seconds: 86_400 }, expiresInSeconds: 2_592_000, maxPerPayment: null, payees: "erc8004-verified" as const, minReputation: 70 };

  it("only treasuries this wizard created (sequenced plan) can draft or register", async () => {
    const r = await req("POST", `${base}/setup/grant/draft`, { kernel: KERNEL, delegate: agent.address, policy });
    expect(r.status).toBe(404);
    expect(String(r.json.error)).toMatch(/isn't a treasury created by this setup wizard/);
    // the wizard created it: a plan for it was sequenced
    const opHash = keccak256(toHex("gw-test:visitor-plan"));
    g.registry.putPlan({ userOpHash: opHash, owner: owner.address, kernel: KERNEL, userOp: {}, createdAt: Date.now() });
    g.registry.finishPlan(opHash, keccak256(toHex("gw-test:visitor-plan-tx")), "sequenced", "335899");
    chain.kernelOwners.set(KERNEL.toLowerCase(), owner.address);
  });

  it("draft → the owner's wallet signs Kernel typed data → registered (ERC-1271), in the tree under the visitor's treasury", async () => {
    const d = await ok(api.SetupGrantDraft, "POST", `${base}/setup/grant/draft`, { kernel: KERNEL, delegate: agent.address, policy });
    expect(d.typedData.domain).toEqual({ name: "Kernel", version: "0.3.1", chainId: CHAIN_ID, verifyingContract: KERNEL });
    expect(d.delegation).toMatchObject({ delegator: KERNEL, delegate: agent.address, signature: "0x" });
    expect(d.summary.join(" ")).toMatch(/1\.5 tUSD8/);
    // eth_signTypedData_v4 over the wrapper == a raw signature over Kernel's wrapped hash
    const td = { ...d.typedData, domain: { ...d.typedData.domain, verifyingContract: d.typedData.domain.verifyingContract as Address }, message: { hash: d.typedData.message.hash as Hex } };
    const sig = await owner.signTypedData(td);
    expect(sig).toBe(await owner.sign({ hash: kernelV31WrappedHash(d.typedData.message.hash as Hex, KERNEL, CHAIN_ID) }));
    const forged = await req("POST", `${base}/setup/grant`, { delegation: { ...d.delegation, signature: `0x00${(await stranger.signTypedData(td)).slice(2)}` } });
    expect(forged.status).toBe(403);
    expect((await req("POST", `${base}/setup/grant`, { delegation: { ...d.delegation, signature: sig } })).status).toBe(400); // missing 0x00
    const r = await ok(api.SetupGrantResult, "POST", `${base}/setup/grant`, { delegation: { ...d.delegation, signature: `0x00${sig.slice(2)}` }, label: "Research (your agent)" });
    expect(r).toMatchObject({ delegationHash: d.delegationHash, treasury: KERNEL });
    const t = await ok(api.Tree, "GET", `${base}/tree`);
    expect(t.nodes.find((n) => n.id === d.delegationHash)).toMatchObject({ kind: "root", treasury: KERNEL, delegateLabel: "Research (your agent)", status: "active", revokeBy: null, cap: "1500000" });
    const tr = await ok(api.SetupTreasury, "GET", `${base}/setup/treasury/${KERNEL}`);
    expect(tr).toMatchObject({ kernel: KERNEL, owner: owner.address, balance: "1021000", grants: [d.delegationHash] });
  });

  it("refuses payee lists, a grant to the owner, and other treasuries' grants", async () => {
    expect((await req("POST", `${base}/setup/grant/draft`, { kernel: KERNEL, delegate: agent.address, policy: { ...policy, payees: "listed" } })).status).toBe(400);
    expect((await req("POST", `${base}/setup/grant/draft`, { kernel: KERNEL, delegate: owner.address, policy })).status).toBe(400);
    expect((await req("POST", `${base}/setup/grant`, { delegation: delegationToJson(root) })).status).toBe(404);
    expect((await req("GET", `${base}/setup/treasury/${TREASURY}`)).status).toBe(404);
  });
});
