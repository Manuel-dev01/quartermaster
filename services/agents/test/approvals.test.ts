import { describe, expect, it } from "vitest";
import { getAddress, isAddressEqual, recoverAddress, slice, type Address } from "viem";
import { ROOT_AUTHORITY, kernelV31WrappedHash, payeeLeaf, delegationDigest } from "@quartermaster/x402-aevum";
import { engagementId, engagementRequestHash, linkTerms, type EngagementTerms } from "@quartermaster/sdk";
import { ApprovalStore, termsFromJson, termsToJson } from "../src/approvals/store.js";
import { approveRequest, describeRequest } from "../src/approvals/approve.js";
import { MARKETDATA, TRANSLATOR_WALLET, TREASURY, fakeCtx, fakeDelegation, localSigner } from "./helpers.js";

const x402 = (amount = "10000") => ({
  kind: "x402" as const,
  url: "http://v.test/marketdata/report",
  vendor: "MarketData",
  vendorAgentId: "1",
  payTo: MARKETDATA,
  amount,
  asset: "0x456569838f1d43009A91ebA4263147Afd7233483" as Address,
  network: "eip155:440050",
  purpose: "sizing",
});

describe("ApprovalStore", () => {
  it("pending → approved → used exactly once; decisions only on pending", () => {
    const s = new ApprovalStore(":memory:");
    const r = s.enqueue({ requester: "research", requesterAddress: TREASURY, summary: "over limit", request: x402() });
    expect(s.list("pending").map((x) => x.id)).toEqual([r.id]);
    const d = fakeDelegation(TREASURY, TREASURY, 2n ** 120n);
    s.approve(r.id, { kind: "x402", delegation: d }, "cfo", Date.now() + 600_000);
    const got = s.get(r.id)!;
    expect(got.status).toBe("approved");
    expect(got.grant).toEqual({ kind: "x402", delegation: d }); // bigint salt round-trips
    expect(() => s.reject(r.id, "cfo", "late")).toThrow(/isn't pending/);
    s.markUsed(r.id);
    expect(() => s.markUsed(r.id)).toThrow(/can't be used/);
    expect(s.get(r.id)!.status).toBe("used");
  });

  it("expires undecided requests and unused grants", () => {
    let now = 1_000_000;
    const s = new ApprovalStore(":memory:", () => now);
    const a = s.enqueue({ requester: "r", requesterAddress: TREASURY, summary: "", request: x402(), waitMs: 1_000 });
    const b = s.enqueue({ requester: "r", requesterAddress: TREASURY, summary: "", request: x402(), waitMs: 60_000 });
    s.approve(b.id, { kind: "x402", delegation: fakeDelegation(TREASURY) }, "cfo", now + 600_000);
    now += 2_000;
    expect(s.get(a.id)!.status).toBe("expired");
    expect(() => s.approve(a.id, { kind: "x402", delegation: fakeDelegation(TREASURY) }, "cfo", now)).toThrow();
    expect(s.get(b.id)!.status).toBe("approved");
    now += 600_000;
    expect(s.get(b.id)!.status).toBe("expired");
    expect(() => s.markUsed(b.id)).toThrow();
  });

  it("waitForDecision returns on a decision or on timeout", async () => {
    const s = new ApprovalStore(":memory:");
    const r = s.enqueue({ requester: "r", requesterAddress: TREASURY, summary: "", request: x402() });
    expect((await s.waitForDecision(r.id, 50, 10)).status).toBe("pending");
    setTimeout(() => s.reject(r.id, "cfo", "no"), 30);
    expect((await s.waitForDecision(r.id, 2_000, 10)).status).toBe("rejected");
  });

  it("escrow terms round-trip through JSON", () => {
    const t: EngagementTerms = { buyer: TREASURY, payee: TRANSLATOR_WALLET, providerAgentId: 3n, amount: 30_000n, deadline: 1_900_000_000n, validator: MARKETDATA, requestHash: `0x${"aa".repeat(32)}`, minResponse: 80, salt: `0x${"bb".repeat(32)}` };
    expect(termsFromJson(termsToJson(t))).toEqual(t);
  });
});

describe("approveRequest (the CFO's signature)", () => {
  const verifiedReads = (wallet: Address, verified = true) => ({
    getAgentWallet: () => wallet,
    isVerified: () => verified,
  });

  it("x402: a single-use root delegation for exactly this payee and amount, 10 minutes, ERC-1271 signed", async () => {
    const ctx = fakeCtx(verifiedReads(MARKETDATA));
    const cfo = localSigner();
    const requester = localSigner().address;
    const s = new ApprovalStore(":memory:");
    const r = s.enqueue({ requester: "research", requesterAddress: requester, summary: "", request: x402("10000") });
    const before = BigInt(Math.floor(Date.now() / 1000));
    const out = await approveRequest(s, r.id, { ctx, treasury: TREASURY, cfo, payeePolicy: { minScore: 80, minCount: 1n, maxAge: 0 }, by: "test" });
    expect(out.status).toBe("approved");
    if (out.grant?.kind !== "x402") throw new Error("expected x402 grant");
    const d = out.grant.delegation;
    expect(d.authority).toBe(ROOT_AUTHORITY);
    expect(getAddress(d.delegator)).toBe(TREASURY);
    expect(getAddress(d.delegate)).toBe(requester);
    const t = linkTerms(ctx, d);
    expect(t.cap).toBe(10_000n);
    expect(t.realm).toBe(TREASURY);
    expect(t.verifiedPayee).toBe("merkle");
    expect(Number(t.expiresAt! - before)).toBeGreaterThanOrEqual(600);
    expect(Number(t.expiresAt! - before)).toBeLessThanOrEqual(602);
    const limited = d.caveats.find((c) => isAddressEqual(c.enforcer, ctx.dep.LimitedCallsEnforcer));
    expect(BigInt(limited!.terms)).toBe(1n);
    const vp = d.caveats.find((c) => isAddressEqual(c.enforcer, ctx.dep.VerifiedPayeeEnforcer))!;
    expect(slice(vp.terms, 64, 96)).toBe(payeeLeaf(MARKETDATA)); // single-leaf Merkle root = the payee
    // Kernel ERC-1271: 0x00 ‖ ECDSA(cfo) over Kernel's wrapped delegation digest
    expect(d.signature.slice(0, 4)).toBe("0x00");
    const wrapped = kernelV31WrappedHash(delegationDigest(d, ctx.chainId, ctx.dep.KernelDelegationManager), TREASURY, ctx.chainId);
    expect(await recoverAddress({ hash: wrapped, signature: `0x${d.signature.slice(4)}` })).toBe(cfo.address);
    expect(out.grantExpiresAt! - Date.now()).toBeLessThanOrEqual(600_000);
    expect(describeRequest(out).join("\n")).toContain("0.01 tUSD8 to MarketData");
  });

  it("x402: refuses to sign for a payee that's no longer verified", async () => {
    const ctx = fakeCtx(verifiedReads(MARKETDATA, false));
    const s = new ApprovalStore(":memory:");
    const r = s.enqueue({ requester: "r", requesterAddress: TREASURY, summary: "", request: x402() });
    await expect(approveRequest(s, r.id, { ctx, treasury: TREASURY, cfo: localSigner(), payeePolicy: { minScore: 80, minCount: 1n, maxAge: 0 }, by: "t" })).rejects.toThrow(/Not signing/);
    expect(s.get(r.id)!.status).toBe("pending");
  });

  const escrowReq = (t: EngagementTerms) => ({ kind: "escrow" as const, providerAgentId: "3", provider: "Translator", terms: termsToJson(t), allowance: "20000", task: "translate" });
  const terms = (o: Partial<EngagementTerms> = {}): EngagementTerms => {
    const salt = `0x${"cd".repeat(32)}` as const;
    return { buyer: TREASURY, payee: TRANSLATOR_WALLET, providerAgentId: 3n, amount: 30_000n, deadline: BigInt(Math.floor(Date.now() / 1000) + 3600), validator: MARKETDATA, requestHash: engagementRequestHash("translate", salt), minResponse: 80, salt, ...o };
  };

  it("escrow: signs the treasury's receiveWithAuthorization with nonce = engagementId, valid 10 minutes", async () => {
    const ctx = fakeCtx(verifiedReads(TRANSLATOR_WALLET));
    const s = new ApprovalStore(":memory:");
    const t = terms();
    const r = s.enqueue({ requester: "growth", requesterAddress: TREASURY, summary: "", request: escrowReq(t) });
    const out = await approveRequest(s, r.id, { ctx, treasury: TREASURY, cfo: localSigner(), payeePolicy: { minScore: 80, minCount: 1n, maxAge: 0 }, by: "t" });
    if (out.grant?.kind !== "escrow") throw new Error("expected escrow grant");
    expect(out.grant.funding.nonce).toBe(engagementId(ctx, t));
    expect(out.grant.funding.validAfter).toBe(0n);
    const ttl = Number(out.grant.funding.validBefore) - Math.floor(Date.now() / 1000);
    expect(ttl).toBeGreaterThan(595);
    expect(ttl).toBeLessThanOrEqual(600);
    expect(out.grant.funding.signature.slice(0, 4)).toBe("0x00");
  });

  it("escrow: refuses a different buyer, a payee that isn't the registered wallet, or a past deadline", async () => {
    const ctx = fakeCtx(verifiedReads(TRANSLATOR_WALLET));
    const s = new ApprovalStore(":memory:");
    const deps = { ctx, treasury: TREASURY, cfo: localSigner(), payeePolicy: { minScore: 80, minCount: 1n, maxAge: 0 }, by: "t" };
    for (const t of [terms({ buyer: MARKETDATA }), terms({ payee: MARKETDATA }), terms({ deadline: 1n })]) {
      const r = s.enqueue({ requester: "growth", requesterAddress: TREASURY, summary: "", request: escrowReq(t) });
      await expect(approveRequest(s, r.id, deps)).rejects.toThrow(/Not signing/);
    }
  });
});
