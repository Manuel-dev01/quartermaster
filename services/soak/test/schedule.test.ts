import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { backoff, decide, nextDelay, periodWindow, type Snapshot } from "../src/schedule";

const limits = readConfig({ QM_SOAK_SIGNER_TOKEN: "x".repeat(30) }).limits;
const base: Snapshot = { nowMs: 1_000_000, settled: 0, unresolved: 0, spent: 0n, reserved: 0n, price: 100n, errors: 0, idleAgents: 3, liveAgents: 3 };

describe("schedule", () => {
  it("defaults to 1,000 payments in 24 h: an 86.4 s mean interval, stops at 1,050 and 0.12 tUSD8", () => {
    const c = readConfig({});
    expect(c.schedule.meanIntervalMs).toBe(86_400);
    expect(c.limits).toMatchObject({ maxCount: 1050, maxSpend: 120_000n, maxPrice: 100n, maxRefusalsPerAgent: 2, minRelayerWei: 80_000_000_000_000_000n });
    expect(c.agents).toEqual(["soak-1", "soak-2", "soak-3"]);
    expect(readConfig({ QM_SOAK_TARGET_COUNT: "500", QM_SOAK_TARGET_HOURS: "48" }).schedule.meanIntervalMs).toBe(345_600);
    expect(() => readConfig({ QM_SOAK_AGENTS: "soak-lead", QM_SOAK_LEAD: "soak-lead" })).toThrow(/different keys/);
    expect(() => readConfig({ QM_SOAK_JITTER: "2" })).toThrow(/between 0 and 1/);
  });

  it("jitters uniformly within mean × (1 ± jitter)", () => {
    expect(nextDelay(1000, 0.4, () => 0)).toBe(600);
    expect(nextDelay(1000, 0.4, () => 0.5)).toBe(1000);
    expect(nextDelay(1000, 0.4, () => 0.999999)).toBe(1400);
    for (let i = 0; i < 500; i++) {
      const d = nextDelay(86_400, 0.4);
      expect(d).toBeGreaterThanOrEqual(51_840);
      expect(d).toBeLessThanOrEqual(120_960);
    }
    expect(nextDelay(1000, 1, () => 0)).toBe(0);
  });

  it("backs off exponentially after consecutive failures, capped", () => {
    expect([0, 1, 2, 3, 4, 10].map((n) => backoff(n, 30_000, 1_800_000))).toEqual([0, 30_000, 60_000, 120_000, 240_000, 1_800_000]);
    expect(backoff(1000, 1, 5)).toBe(5);
  });

  it("finds the on-chain period window", () => {
    expect(periodWindow(1000, 1000, 86400)).toEqual({ startS: 1000, endS: 87400 });
    expect(periodWindow(87400, 1000, 86400)).toEqual({ startS: 87400, endS: 173800 });
    expect(periodWindow(500, 1000, 86400)).toEqual({ startS: 1000, endS: 87400 });
  });

  it("goes when nothing stands in the way", () => {
    expect(decide(base, limits)).toEqual({ action: "go" });
  });

  it("stops for good at the count, the spend, the run time; stops with a reason on errors or no live agents", () => {
    expect(decide({ ...base, settled: 1050 }, limits)).toMatchObject({ action: "stop", done: true, reason: expect.stringMatching(/1050 payments settled/) });
    expect(decide({ ...base, spent: 119_950n }, limits)).toMatchObject({ action: "stop", done: true, reason: expect.stringMatching(/spending limit: 0.11995 tUSD8 settled of 0.12/) });
    expect(decide({ ...base, spent: 119_900n }, limits)).toEqual({ action: "go" }); // exactly one more fits
    expect(decide({ ...base, firstAtMs: base.nowMs - 72 * 3_600_000 }, limits)).toMatchObject({ action: "stop", done: true });
    expect(decide({ ...base, errors: 150 }, limits)).toMatchObject({ action: "stop", done: false });
    expect(decide({ ...base, liveAgents: 0, idleAgents: 0 }, limits)).toMatchObject({ action: "stop", done: false, reason: expect.stringMatching(/halted/) });
  });

  it("counts payments in flight as reserved: never over the count or the spend", () => {
    expect(decide({ ...base, settled: 1048, unresolved: 2 }, limits)).toMatchObject({ action: "wait" });
    expect(decide({ ...base, spent: 119_800n, reserved: 200n }, limits)).toMatchObject({ action: "wait" });
  });

  it("stops at the gas budget (0.7 tQDAY by default), reserving gas for payments in flight", () => {
    const each = 600_000n * 10n ** 9n; // 0.0006 tQDAY
    expect(readConfig({}).limits.maxGasWei).toBe(700_000_000_000_000_000n);
    expect(decide({ ...base, gasWei: 699_400_000_000_000_000n, gasPerPaymentWei: each }, limits)).toEqual({ action: "go" });
    expect(decide({ ...base, gasWei: 699_400_000_000_000_001n, gasPerPaymentWei: each }, limits)).toMatchObject({ action: "stop", done: true, reason: expect.stringMatching(/gas budget: 0.6994 tQDAY of 0.7/) });
    expect(decide({ ...base, gasWei: 698_900_000_000_000_000n, gasPerPaymentWei: each, unresolved: 1 }, limits)).toMatchObject({ action: "wait", reason: expect.stringMatching(/gas budget is reserved/) });
  });

  it("waits during backoff, while the relayer is low, near the daily limit and when every agent is busy", () => {
    expect(decide({ ...base, backoffUntilMs: base.nowMs + 5 }, limits)).toEqual({ action: "wait", reason: "Backing off after errors.", untilMs: base.nowMs + 5 });
    expect(decide({ ...base, backoffUntilMs: base.nowMs - 1 }, limits)).toEqual({ action: "go" });
    expect(decide({ ...base, relayerWei: 79_999_999_999_999_999n }, limits)).toMatchObject({ action: "wait", reason: expect.stringMatching(/relayer is low/) });
    expect(decide({ ...base, relayerWei: 80_000_000_000_000_000n }, limits)).toEqual({ action: "go" });
    const period = { amount: 120_000n, used: 113_900n, endsAtMs: 9e12 };
    expect(decide({ ...base, period }, limits)).toEqual({ action: "go" }); // 114,000 = 95 %
    expect(decide({ ...base, period: { ...period, used: 114_000n } }, limits)).toMatchObject({ action: "wait", untilMs: 9e12 });
    expect(decide({ ...base, idleAgents: 0 }, limits)).toEqual({ action: "wait", reason: "Every agent is busy." });
  });
});
