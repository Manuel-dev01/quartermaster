/**
 * End to end over HTTP (in-process): client fetchWithPayment → vendor Hono app with paywall → facilitator app.
 * Needs the fork on FORK_RPC (default http://127.0.0.1:8562, chain 440050).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { parseAbi, type Hex } from "viem";
import {
  Facilitator,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  Ledger,
  TUSD8,
  createEip3009Payment,
  createErc7710Payment,
  decodePaymentRequired,
  decodePaymentResponse,
  fetchWithPayment,
  paywall,
  selectRequirement,
  type PaymentPayload,
} from "@quartermaster/x402-aevum";
import { createApp } from "../src/app";
import { FORK_CHAIN_ID, acct, deal, deployment, forkAvailable, publicClient, testClient, tusd8Balance } from "../../../packages/x402-aevum/test/fork/helpers";
import { buildTree, type Tree } from "../../../packages/x402-aevum/test/fork/tree";

const live = await forkAvailable();
const relayer = acct("relayer");
const merchant = acct("merchant").address;
const FAC = "http://facilitator.local";
const dep = deployment();

function stack(opts: { receiptTimeoutMs?: number } = {}) {
  const facilitator = new Facilitator({
    client: publicClient,
    relayer,
    chainId: FORK_CHAIN_ID,
    ledger: new Ledger(),
    delegationManagers: [dep.KernelDelegationManager],
    limitedCallsEnforcer: dep.LimitedCallsEnforcer,
    receiptTimeoutMs: opts.receiptTimeoutMs ?? 15_000,
    receiptPollingMs: 50,
  });
  const facApp = createApp({ facilitator, client: publicClient });
  const facFetch = (url: string, init?: RequestInit) => Promise.resolve(facApp.request(url, init));
  const vendor = new Hono();
  vendor.use("/data", paywall({ price: "0.01", payTo: merchant, description: "Market data", facilitatorUrl: FAC, fetch: facFetch }));
  vendor.get("/data", (c) => c.json({ quote: 42 }));
  vendor.use("/broken", paywall({ price: "0.01", payTo: merchant, facilitatorUrl: FAC, fetch: facFetch }));
  vendor.get("/broken", (c) => c.json({ error: "upstream down" }, 500));
  const vendorFetch = (input: string | URL | Request, init?: RequestInit) => Promise.resolve(vendor.request(String(input), init));
  return { facilitator, facApp, vendor, vendorFetch };
}

const authState = (from: Hex, nonce: Hex) =>
  publicClient.readContract({
    address: TUSD8.address,
    abi: parseAbi(["function authorizationState(address,bytes32) view returns (bool)"]),
    functionName: "authorizationState",
    args: [from, nonce],
  });

describe.skipIf(!live)("facilitator service end to end (fork)", () => {
  let snap: Hex;
  let tree: Tree;
  const s = stack();

  beforeAll(async () => {
    snap = await testClient.snapshot();
    await testClient.setBalance({ address: relayer.address, value: 10n ** 19n });
    await deal(acct("payer").address, 1_000_000n);
    tree = await buildTree(dep);
  });
  afterAll(async () => {
    await testClient.setAutomine(true);
    if (snap) await testClient.revert({ id: snap });
  });

  const payEoa = (pr: Parameters<typeof selectRequirement>[0]) =>
    createEip3009Payment({ signer: { kind: "eoa", account: acct("payer") }, requirements: selectRequirement(pr, { methods: ["eip3009"] })!, resource: pr.resource });

  it("/supported, /health and malformed bodies", async () => {
    const sup = await (await s.facApp.request("/supported")).json();
    expect(sup.kinds[0]).toMatchObject({ x402Version: 2, scheme: "exact", network: "eip155:440050" });
    expect(sup.kinds[0].extra.assetTransferMethods).toEqual(["eip3009", "erc7710"]);
    expect(sup.signers["eip155:*"]).toEqual([relayer.address]);
    const h = await (await s.facApp.request("/health")).json();
    expect(h).toMatchObject({ ok: true, relayer: relayer.address });
    const bad = await s.facApp.request("/verify", { method: "POST", body: "nope", headers: { "content-type": "application/json" } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ isValid: false, invalidReason: "invalid_payload" });
    expect((await s.facApp.request("/settlements/eip3009:0x0:0x0")).status).toBe(404);
  });

  it("402 challenge carries PAYMENT-REQUIRED with both methods", async () => {
    const res = await s.vendorFetch("http://vendor.local/data");
    expect(res.status).toBe(402);
    const pr = decodePaymentRequired(res.headers.get(HEADER_PAYMENT_REQUIRED)!);
    expect(pr.accepts.map((a) => a.extra?.assetTransferMethod ?? "eip3009")).toEqual(["eip3009", "erc7710"]);
    expect(pr.accepts[0]).toMatchObject({ amount: "10000", payTo: merchant, asset: TUSD8.address, network: "eip155:440050" });
    expect(pr.accepts[1]!.extra).toMatchObject({ delegationManager: dep.KernelDelegationManager, delegate: relayer.address });
    expect(res.headers.get("Access-Control-Expose-Headers")).toMatch(/PAYMENT-REQUIRED/);
    const bad = await s.vendorFetch("http://vendor.local/data", { headers: { [HEADER_PAYMENT_SIGNATURE]: "!!!" } });
    expect(bad.status).toBe(400);
  });

  it("eip3009: pays, gets the data and a PAYMENT-RESPONSE; replaying the header is rejected with no new tx", async () => {
    const before = await tusd8Balance(merchant);
    let sent: PaymentPayload | undefined;
    const out = await fetchWithPayment("http://vendor.local/data", {}, { fetch: s.vendorFetch as typeof fetch, pay: async (pr) => (sent = await payEoa(pr)) });
    expect(out.response.status).toBe(200);
    expect(await out.response.json()).toEqual({ quote: 42 });
    expect(out.settlement).toMatchObject({ success: true, status: "settled" });
    expect(await tusd8Balance(merchant)).toBe(before + 10_000n);
    const view = await (await s.facApp.request(`/settlements/${encodeURIComponent(out.settlement!.settlementId!)}`)).json();
    expect(view).toMatchObject({ state: "settled", status: "sequenced", transaction: out.settlement!.transaction });

    const header = { [HEADER_PAYMENT_SIGNATURE]: (await import("@quartermaster/x402-aevum")).encodePaymentSignature(sent!) };
    const replay = await s.vendorFetch("http://vendor.local/data", { headers: header });
    expect(replay.status).toBe(402);
    expect((await replay.json()).error).toMatch(/already been used/);
    // a different merchant process (no delivery memory) is still protected by the facilitator
    const other = stack();
    const replay2 = await other.vendorFetch("http://vendor.local/data", { headers: header });
    expect(replay2.status).toBe(402);
    expect((await replay2.json()).invalidReason).toBe("invalid_exact_evm_payload_nonce_used");
    expect(await tusd8Balance(merchant)).toBe(before + 10_000n);
  });

  it("a failing handler is never charged", async () => {
    let sent: PaymentPayload | undefined;
    const out = await fetchWithPayment("http://vendor.local/broken", {}, { fetch: s.vendorFetch as typeof fetch, pay: async (pr) => (sent = await payEoa(pr)) });
    expect(out.response.status).toBe(500);
    const a = (sent!.payload as { authorization: { from: Hex; nonce: Hex } }).authorization;
    expect(await authState(a.from, a.nonce)).toBe(false);
  });

  it("erc7710: Research's single-use leaf over a 3-link chain pays through the paywall", async () => {
    const before = await tusd8Balance(merchant);
    const out = await fetchWithPayment("http://vendor.local/data", {}, {
      fetch: s.vendorFetch as typeof fetch,
      pay: async (pr) => {
        const requirements = selectRequirement(pr, { methods: ["erc7710"] })!;
        const { payment } = await createErc7710Payment({
          requirements,
          parentChain: tree.parentChain,
          leafSigner: acct("research"),
          deployment: dep,
          payeeProof: tree.payees.proof(merchant),
          resource: pr.resource,
        });
        return payment;
      },
    });
    expect(out.response.status).toBe(200);
    expect(out.settlement).toMatchObject({ success: true, payer: tree.treasury });
    expect(await tusd8Balance(merchant)).toBe(before + 10_000n);
  });

  it("pending: 402 {status:'pending', txHash, settlementId}; client polls, retries the SAME header, gets the data once", async () => {
    const p = stack({ receiptTimeoutMs: 300 });
    await testClient.setAutomine(false);
    try {
      const first = await p.vendorFetch("http://vendor.local/data");
      const pr = decodePaymentRequired(first.headers.get(HEADER_PAYMENT_REQUIRED)!);
      const payment = await payEoa(pr);
      const { encodePaymentSignature } = await import("@quartermaster/x402-aevum");
      const header = { [HEADER_PAYMENT_SIGNATURE]: encodePaymentSignature(payment) };

      const r1 = await p.vendorFetch("http://vendor.local/data", { headers: header });
      expect(r1.status).toBe(402);
      const pending = decodePaymentResponse(r1.headers.get(HEADER_PAYMENT_RESPONSE)!);
      expect(pending).toMatchObject({ status: "pending", errorReason: "settlement_pending" });
      expect(pending.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      const body = await r1.json();
      expect(body).toMatchObject({ status: "pending", txHash: pending.txHash, settlementId: pending.settlementId });

      const poll1 = await (await p.facApp.request(`/settlements/${encodeURIComponent(pending.settlementId!)}`)).json();
      expect(poll1.status).toBe("submitted");
      const r2 = await p.vendorFetch("http://vendor.local/data", { headers: header });
      expect(r2.status).toBe(402); // still pending, still the same tx
      expect(decodePaymentResponse(r2.headers.get(HEADER_PAYMENT_RESPONSE)!).txHash).toBe(pending.txHash);

      await testClient.mine({ blocks: 1 });
      const r3 = await p.vendorFetch("http://vendor.local/data", { headers: header });
      expect(r3.status).toBe(200);
      expect(await r3.json()).toEqual({ quote: 42 });
      const done = decodePaymentResponse(r3.headers.get(HEADER_PAYMENT_RESPONSE)!);
      expect(done).toMatchObject({ success: true, transaction: pending.txHash });

      const r4 = await p.vendorFetch("http://vendor.local/data", { headers: header });
      expect(r4.status).toBe(402); // delivered once; replay rejected
    } finally {
      await testClient.setAutomine(true);
    }
  });
});
