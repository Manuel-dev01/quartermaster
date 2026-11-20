import { describe, expect, it } from "vitest";
import { HttpRequestError } from "viem";
import { PaymentRateLimiter, TokenBucketLimiter, backoffDelay, isTransientRpcError, translateRevert, withBackoff } from "../../src";

describe("backoff", () => {
  it("full jitter stays within the exponential cap", () => {
    expect(backoffDelay(0, { baseMs: 100, random: () => 0.999 })).toBe(99);
    expect(backoffDelay(3, { baseMs: 100, random: () => 0.999 })).toBe(799);
    expect(backoffDelay(20, { baseMs: 100, maxMs: 1000, random: () => 0.999 })).toBe(999);
    expect(backoffDelay(5, { random: () => 0 })).toBe(0);
  });

  it("retries transient errors, then gives up", async () => {
    const delays: number[] = [];
    let n = 0;
    const out = await withBackoff(
      async () => {
        if (n++ < 2) throw new HttpRequestError({ url: "http://x", status: 429, body: {} });
        return "ok";
      },
      { sleep: async (ms) => void delays.push(ms), random: () => 0.5, baseMs: 100 },
    );
    expect(out).toBe("ok");
    expect(delays).toEqual([50, 100]);
    let m = 0;
    await expect(
      withBackoff(
        async () => {
          m++;
          throw new HttpRequestError({ url: "http://x", status: 500, body: {} });
        },
        { retries: 3, sleep: async () => {} },
      ),
    ).rejects.toThrow();
    expect(m).toBe(4);
  });

  it("never retries non-transient errors (a revert stays a revert)", async () => {
    let n = 0;
    await expect(
      withBackoff(async () => {
        n++;
        throw new Error("execution reverted: FiatTokenV2: invalid signature");
      }),
    ).rejects.toThrow(/invalid signature/);
    expect(n).toBe(1);
    expect(isTransientRpcError(new HttpRequestError({ url: "http://x", status: 400, body: {} }))).toBe(false);
    expect(isTransientRpcError(new Error("socket hang up"))).toBe(true);
  });
});

describe("rate limits", () => {
  it("token bucket refills over time", () => {
    let t = 0;
    const b = new TokenBucketLimiter({ capacity: 2, refillPerSecond: 1 }, () => t);
    expect([b.take("a"), b.take("a"), b.take("a")]).toEqual([true, true, false]);
    t = 1000;
    expect(b.take("a")).toBe(true);
    expect(b.take("b")).toBe(true); // separate key
  });

  it("per-payer limit trips before the global one", () => {
    const l = new PaymentRateLimiter({ perPayer: { capacity: 1, refillPerSecond: 0 }, global: { capacity: 3, refillPerSecond: 0 } }, () => 0);
    expect(l.allow("0xA")).toBe(true);
    expect(l.allow("0xa")).toBe(false); // same payer, case-insensitive
    expect(l.allow("0xB")).toBe(true);
    expect(l.allow("0xC")).toBe(true);
    expect(l.allow("0xD")).toBe(false); // global exhausted
  });
});

describe("plain-language reverts", () => {
  it("translates enforcer and token reverts", () => {
    expect(translateRevert("VerifiedPayeeEnforcer:payee-not-allowlisted")).toMatch(/isn't on the verified payee list/);
    expect(translateRevert("CannotUseADisabledDelegation()")).toMatch(/revoked/);
    expect(translateRevert("CircuitBreakerEnforcer:delegation-tripped")).toMatch(/guardian has frozen/);
    expect(translateRevert("FiatTokenV2: authorization is used or canceled")).toMatch(/already been used/);
    expect(translateRevert("weird")).toMatch(/would revert: weird/);
  });
});
