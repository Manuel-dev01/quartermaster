import { describe, expect, it } from "vitest";
import { decodeFunctionData, hashTypedData, recoverAddress, recoverTypedDataAddress, zeroHash, type Hex } from "viem";
import { TUSD8, kernelV31WrappedHash } from "@quartermaster/x402-aevum";
import {
  deliverableUri,
  engagementEscrowAbi,
  engagementId,
  engagementRequestHash,
  escrowCalls,
  escrowFundingTypedData,
  signEscrowFunding,
  validationCalls,
  validationResult,
  type EngagementTerms,
} from "@quartermaster/sdk";
import { validateTranslation } from "../src/agents/validator.js";
import { Watchtower } from "../src/runtime/watchtower.js";
import { MARKETDATA, TRANSLATOR_WALLET, TREASURY, fakeCtx, localSigner } from "./helpers.js";

const salt = `0x${"01".repeat(32)}` as Hex;
const terms = (o: Partial<EngagementTerms> = {}): EngagementTerms => ({
  buyer: TREASURY,
  payee: TRANSLATOR_WALLET,
  providerAgentId: 3n,
  amount: 30_000n,
  deadline: 1_900_000_000n,
  validator: MARKETDATA,
  requestHash: engagementRequestHash("job", salt),
  minResponse: 80,
  salt,
  ...o,
});

describe("escrow helpers (SDK)", () => {
  const ctx = fakeCtx();
  it("request hash binds job and salt; engagement id binds every term and the chain", () => {
    expect(engagementRequestHash("job", salt)).toBe(engagementRequestHash("job", salt));
    expect(engagementRequestHash("job", salt)).not.toBe(engagementRequestHash("job2", salt));
    expect(engagementRequestHash("job", salt)).not.toBe(engagementRequestHash("job", `0x${"02".repeat(32)}`));
    const id = engagementId(ctx, terms());
    expect(engagementId(ctx, terms({ amount: 30_001n }))).not.toBe(id);
    expect(engagementId(ctx, terms({ payee: MARKETDATA }))).not.toBe(id);
    expect(engagementId({ ...ctx, chainId: 44005 }, terms())).not.toBe(id);
  });

  it("funding typed data: ReceiveWithAuthorization buyer → escrow, nonce = engagement id, tUSD8 domain v2", () => {
    const td = escrowFundingTypedData(ctx, terms(), 0n, 100n);
    expect(td.domain).toEqual({ name: "tUSD8", version: "2", chainId: 440050, verifyingContract: TUSD8.address });
    expect(td.message).toMatchObject({ from: TREASURY, to: ctx.engagementEscrow, value: 30_000n, nonce: engagementId(ctx, terms()) });
  });

  it("kernel and EOA funding signatures recover to the signer", async () => {
    const owner = localSigner();
    const k = await signEscrowFunding(ctx, terms(), { owner, kind: "kernel", now: 1_000n });
    expect(k.validBefore).toBe(1_600n);
    const digest = hashTypedData(escrowFundingTypedData(ctx, terms(), k.validAfter, k.validBefore));
    expect(await recoverAddress({ hash: kernelV31WrappedHash(digest, TREASURY, 440050), signature: `0x${k.signature.slice(4)}` })).toBe(owner.address);
    const eoa = localSigner();
    const e = await signEscrowFunding(ctx, terms({ buyer: eoa.address }), { owner: eoa, kind: "eoa", now: 1_000n });
    expect(await recoverTypedDataAddress({ ...escrowFundingTypedData(ctx, terms({ buyer: eoa.address }), 0n, 1_600n), signature: e.signature })).toBe(eoa.address);
    await expect(signEscrowFunding(ctx, terms(), { owner: eoa, kind: "eoa" })).rejects.toThrow(/buyer/);
  });

  it("calldata encodes the exact terms; responses outside 0..100 are rejected", () => {
    const c = escrowCalls.fund(ctx, terms(), { validAfter: 0n, validBefore: 9n, signature: "0x1234" });
    const d = decodeFunctionData({ abi: engagementEscrowAbi, data: c.data });
    expect(d.functionName).toBe("fund");
    expect((d.args![0] as { payee: string }).payee).toBe(TRANSLATOR_WALLET);
    expect(() => validationCalls.respond(MARKETDATA, zeroHash, 101, "", zeroHash, "")).toThrow();
  });

  it("validationResult mirrors the escrow: pending bare 0 isn't an answer; only the agreed validator for the agreed agent counts", () => {
    const t = terms();
    const v = { validator: MARKETDATA, agentId: 3n, response: 0, responseHash: zeroHash, tag: "", lastUpdate: 5n };
    expect(validationResult(t, undefined)).toEqual({ answered: false, response: 0 });
    expect(validationResult(t, v)).toEqual({ answered: false, response: 0 }); // filed, not answered
    expect(validationResult(t, { ...v, response: 95 })).toEqual({ answered: true, response: 95 });
    expect(validationResult(t, { ...v, responseHash: `0x${"09".repeat(32)}` })).toEqual({ answered: true, response: 0 }); // explicit fail
    expect(validationResult(t, { ...v, response: 95, validator: TREASURY }).answered).toBe(false);
    expect(validationResult(t, { ...v, response: 95, agentId: 4n }).answered).toBe(false);
  });

  it("deliverableUri is a data: URI with a stable hash", () => {
    const a = deliverableUri({ x: 1n });
    expect(a.uri.startsWith("data:application/json;base64,")).toBe(true);
    expect(JSON.parse(Buffer.from(a.uri.split(",")[1]!, "base64").toString())).toEqual({ x: "1" });
    expect(deliverableUri({ x: 1n }).hash).toBe(a.hash);
  });
});

describe("validator", () => {
  const job = "Translate this exact text into Spanish (language code es): Quartermaster gives every agent a budget.";
  const good = { engagementId: "0x1", providerAgentId: "3", source: "Quartermaster gives every agent a budget.", to: "es", translation: "[es] Quartermaster gives every agent a budget.", expenses: [], note: "" };
  it("passes a faithful delivery and fails others with a non-zero score (so a fail counts on chain)", () => {
    const ok = validateTranslation(job, good);
    expect(ok.score).toBe(95);
    expect(ok.hash).toMatch(/^0x[0-9a-f]{64}$/);
    for (const bad of [{ ...good, source: "something else entirely" }, { ...good, translation: good.source }, { ...good, to: "spanish!" }, { nope: 1 }]) {
      const v = validateTranslation(job, bad);
      expect(v.score).toBeLessThan(80);
      expect(v.score).toBeGreaterThan(0);
    }
  });
});

describe("watchtower", () => {
  const link = `0x${"aa".repeat(32)}` as Hex;
  const mk = (now: { t: number }) => {
    const trips: string[] = [];
    const alerts: string[] = [];
    const w = new Watchtower({ now: () => now.t, windowMs: 1_000, trip: async (_d, s) => (trips.push(s), `0x${"bb".repeat(32)}`), alert: (a) => alerts.push(a.level) });
    return { w, trips, alerts };
  };
  const d = (kind: "policy" | "chain") => ({ agent: "research", address: TREASURY, linkHash: link, kind, reason: "r" });

  it("one chain refusal trips at once, and only once", async () => {
    const { w, trips, alerts } = mk({ t: 0 });
    expect((await w.deny(d("chain"))).tripped).toBe(true);
    expect((await w.deny(d("chain"))).tripped).toBe(false);
    expect(trips).toHaveLength(1);
    expect(w.isTripped(link)).toBe(true);
    expect(alerts).toContain("critical");
  });

  it("policy refusals need three inside the window", async () => {
    const now = { t: 0 };
    const { w, trips } = mk(now);
    await w.deny(d("policy"));
    await w.deny(d("policy"));
    now.t = 2_000; // the first two fall out of the window
    expect((await w.deny(d("policy"))).tripped).toBe(false);
    await w.deny(d("policy"));
    expect((await w.deny(d("policy"))).tripped).toBe(true);
    expect(trips).toHaveLength(1);
  });
});
