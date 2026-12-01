import { describe, expect, it } from "vitest";
import { computeStats, percentile, spread } from "../src/stats";
import type { PaymentRow } from "../src/store";

const row = (id: number, p: Partial<PaymentRow>): PaymentRow => ({
  id,
  run: "0xrun",
  agent: "soak-1",
  url: "u",
  state: "settled",
  prelim: null,
  amount: 100n,
  leafHash: null,
  settlementId: null,
  tx: `0x${id.toString(16).padStart(64, "0")}`,
  blockNumber: null,
  gasUsed: 630_000n,
  gasPrice: 1_000_000_000n,
  receiptStatus: "success",
  finality: null,
  stage: null,
  reason: null,
  code: null,
  latencyMs: id * 1000,
  reconciled: false,
  startedAt: 1_700_000_000_000 + id * 60_000,
  endedAt: 1_700_000_000_000 + id * 60_000 + 5_000,
  ...p,
});
const info = { chainId: 44005, run: "0xrun", treasury: "0xT", lead: { name: "soak-lead", address: "0xL" }, mode: "tree", resourceUrl: "https://v/marketdata/tick", state: "running" };

describe("stats", () => {
  it("nearest-rank percentiles and evenly spread samples", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 50)).toBe(50);
    expect(percentile(xs, 95)).toBe(95);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 50)).toBeNull();
    expect(spread([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 3)).toEqual([1, 6, 11]);
    expect(spread([1, 2], 10)).toEqual([1, 2]);
  });

  it("counts outcomes, latency of settled payments only, gas and tQDAY from receipts, tUSD8 and relayer", () => {
    const rows = [
      ...Array.from({ length: 20 }, (_, i) => row(i + 1, {})),
      row(21, { state: "refused", reason: "over cap", latencyMs: 1 }),
      row(22, { state: "failed", reason: "vendor down", gasUsed: null }),
      row(23, { state: "pending", gasUsed: null }),
      row(24, { reconciled: true, latencyMs: 999_999, finality: "verified" }),
      row(25, { gasUsed: null, gasPrice: null }), // receipt not read yet
    ];
    const st = computeStats(info, rows, [{ agent: "soak-1", address: "0xA", hash: "0xh", delegation: "{}", createdAt: 0 }], [
      { at: 1, address: "0xR", wei: 320_000_000_000_000_000n },
      { at: 2, address: "0xR", wei: 300_000_000_000_000_000n },
    ], { now: 1_700_000_000_000 + 26 * 60_000 });
    expect(st.counts).toEqual({ attempts: 25, settled: 22, settledViaReconcile: 1, refused: 1, failed: 1, abandoned: 0, unresolved: 1 });
    expect(st.successRate).toBe(91.67);
    expect(st.latencyMs).toMatchObject({ n: 21, p50: 11_000, p95: 20_000, max: 25_000 }); // reconciled latency excluded
    expect(st.gas).toMatchObject({ receipts: 21, total: String(21 * 630_000), perPayment: 630_000, avgGasPriceGwei: 1, tqdaySpent: "0.01323", reverted: 0 });
    expect(st.tusd8).toEqual({ spentAtomic: "2200", spent: "0.0022", avgPriceAtomic: "100" });
    expect(st.relayer).toMatchObject({ address: "0xR", latest: "0.3", minWei: "300000000000000000", samples: 2 });
    expect(st.finality).toEqual({ sequenced: 21, verified: 1 });
    expect(st.reasons).toEqual([
      { outcome: "refused", reason: "over cap", count: 1 },
      { outcome: "failed", reason: "vendor down", count: 1 },
    ]);
    expect(st.samples).toHaveLength(10);
    expect(st.samples[0]!.url).toMatch(/^https:\/\/explorer-test\.qday\.info\/tx\/0x/);
    expect(st.agents[0]).toMatchObject({ name: "soak-1", address: "0xA", settled: 22, refused: 1, failed: 1, unresolved: 1, spentAtomic: "2200" });
  });

  it("fork runs get no explorer links; an empty run is all n/a", () => {
    const st = computeStats({ ...info, chainId: 440050 }, [row(1, {})], [], []);
    expect(st.samples[0]!.url).toBeNull();
    const empty = computeStats(info, [], [], []);
    expect(empty.counts.attempts).toBe(0);
    expect(empty.latencyMs.p50).toBeNull();
    expect(empty.successRate).toBeNull();
  });
});
