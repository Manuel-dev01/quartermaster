/** Pure pieces of the additive console routes: spending stats, the tzOffset guard, receipt purposes and lineage. */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as api from "@quartermaster/api";
import { delegationHash, type Delegation } from "@quartermaster/x402-aevum";
import { Labels, PurposeBook, Registry, SANDBOX_PURPOSE, computeStats, parseTzOffset, startOfDay } from "../src";
import { tmp } from "./helpers";

const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;
const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
const NOW = Date.parse("2026-12-01T15:00:00.000Z");
const receipt = (o: Partial<api.Receipt> & { createdAt: string; amount: string; agent: string }): api.Receipt => ({
  id: `r-${Math.random().toString(36).slice(2)}`,
  tx: H(1),
  explorerUrl: null,
  block: "1",
  stage: "sequenced",
  stageText: "x",
  payer: A(1),
  payee: A(2),
  payeeLabel: "MarketData",
  purpose: null,
  authorityChain: [],
  signature: null,
  ...o,
});
const approval = (createdAt: string, status: api.Approval["status"] = "pending"): api.Approval => ({ id: createdAt, kind: "payment", status, requestedBy: "research", payee: A(2), payeeLabel: "MarketData", amount: "10000", reason: "over limit", createdAt, expiresAt: null });

describe("stats", () => {
  it("startOfDay follows the viewer's time zone; tzOffset is clamped", () => {
    expect(new Date(startOfDay(NOW, 0)).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    // UTC+1 (getTimezoneOffset −60): local midnight is 23:00 UTC the day before
    expect(new Date(startOfDay(NOW, -60)).toISOString()).toBe("2026-11-30T23:00:00.000Z");
    // UTC−10 (600): at 15:00 UTC it's 05:00 local on Dec 1 → midnight local = 10:00 UTC
    expect(new Date(startOfDay(NOW, 600)).toISOString()).toBe("2026-12-01T10:00:00.000Z");
    expect(parseTzOffset("-60")).toBe(-60);
    expect(parseTzOffset("9999")).toBe(0);
    expect(parseTzOffset("1e3")).toBe(0);
    expect(parseTzOffset(undefined)).toBe(0);
  });

  it("sums today and the last 7 days by agent; failed payments don't count as spend", () => {
    const rs = [
      receipt({ createdAt: "2026-12-01T14:00:00.000Z", amount: "10000", agent: "research" }),
      receipt({ createdAt: "2026-12-01T01:00:00.000Z", amount: "2500", agent: "translator" }),
      receipt({ createdAt: "2026-11-28T12:00:00.000Z", amount: "20000", agent: "research" }),
      receipt({ createdAt: "2026-12-01T13:00:00.000Z", amount: "99000", agent: "research", stage: "failed" }),
      receipt({ createdAt: "2026-11-20T12:00:00.000Z", amount: "70000", agent: "growth" }), // older than a week
      receipt({ createdAt: "2026-12-01T12:00:00.000Z", amount: "1000", agent: "sandbox", stage: "signed" }), // still settling: counted
    ];
    const s = api.Stats.parse(computeStats(rs, [approval("2026-12-01T14:30:00.000Z"), approval("2026-12-01T14:46:00.000Z"), approval("2026-12-01T10:00:00.000Z", "used")], { now: NOW }));
    expect(s.today).toEqual({ spent: "13500", payments: 3 });
    expect(s.week).toEqual({ spent: "33500", payments: 4 });
    expect(s.failedWeek).toBe(1);
    expect(s.byAgent.map((a) => [a.agent, a.spentToday, a.spentWeek, a.paymentsWeek])).toEqual([
      ["research", "10000", "30000", 2],
      ["translator", "2500", "2500", 1],
      ["sandbox", "1000", "1000", 1],
    ]);
    expect(s.byAgent[0]!.lastAt).toBe("2026-12-01T14:00:00.000Z");
    expect(s.pendingApprovals).toBe(2);
    expect(s.oldestPendingAt).toBe("2026-12-01T14:30:00.000Z");
    expect(s.todaySince).toBe("2026-12-01T00:00:00.000Z");
    // in UTC+1 the 01:00 UTC payment is still "today" and nothing changes; in UTC−10 it was yesterday
    expect(computeStats(rs, [], { now: NOW, tzOffset: 600 }).today).toEqual({ spent: "11000", payments: 2 });
  });

  it("an empty ledger gives zeros, not errors", () => {
    const s = api.Stats.parse(computeStats([], [], { now: NOW }));
    expect(s).toMatchObject({ today: { spent: "0", payments: 0 }, week: { spent: "0", payments: 0 }, byAgent: [], pendingApprovals: 0, oldestPendingAt: null });
  });
});

describe("receipt purposes and lineage", () => {
  const del = (delegator: `0x${string}`, delegate: `0x${string}`, authority: `0x${string}`, salt: bigint): Delegation => ({ delegator, delegate, authority, caveats: [], salt, signature: "0xabcd" });

  it("names sandbox payments, one-time approvals and showcase transactions; unknown stays null", () => {
    const reg = new Registry(join(tmp("qm-gw-purpose-"), "r.sqlite"));
    const root = del(A(10), A(11), `0x${"f".repeat(64)}`, 1n);
    const rootHash = reg.put(root, { kind: "root", label: "Judge sandbox issuer", source: "bootstrap" });
    const session = del(A(11), A(12), rootHash, 2n);
    const sessionHash = reg.put(session, { kind: "leaf", label: "Sandbox visitor", source: "sandbox" });
    const grant = H(77);
    const book = new PurposeBook({ registry: reg, approvalPurposes: () => new Map([[grant, "Q4 market report"]]), runNote: (tx) => (tx === H(5) ? "Showcase run: research pay MarketData" : undefined) });
    const words = book.describe([
      receipt({ createdAt: "x", amount: "1", agent: "a", authorityChain: [H(1), sessionHash, rootHash] }),
      receipt({ createdAt: "x", amount: "1", agent: "a", authorityChain: [H(1), grant.toUpperCase().replace("0X", "0x") as `0x${string}`] }),
      receipt({ createdAt: "x", amount: "1", agent: "a", tx: H(5), authorityChain: [H(1)] }),
      receipt({ createdAt: "x", amount: "1", agent: "a", tx: H(6), authorityChain: [H(1)] }),
    ]);
    expect(words).toEqual([SANDBOX_PURPOSE, "One-time approval: Q4 market report", "Showcase run: research pay MarketData", null]);
    expect(delegationHash(session).toLowerCase()).toBe(sessionHash.toLowerCase());
    reg.close();
  });

  it("lineage resolves known hops with labels and signatures, leaf first", async () => {
    const reg = new Registry(join(tmp("qm-gw-lineage-"), "r.sqlite"));
    const root = del(A(10), A(11), `0x${"f".repeat(64)}`, 1n);
    const rootHash = reg.put(root, { kind: "root", label: "Growth", source: "registered" });
    const labels = new Labels();
    labels.set(A(10), "Treasury");
    const ctx = { dep: {}, chainId: 440050 } as never; // describeDelegation is tolerated to fail → caveats []
    const l = api.Lineage.parse(new PurposeBook({ registry: reg }).lineage(ctx, labels, "r1", [H(3), rootHash]));
    expect(l.hops[0]).toMatchObject({ hash: H(3), known: false, kind: "leaf", signature: null });
    expect(l.hops[1]).toMatchObject({ known: true, kind: "root", delegatorLabel: "Treasury", delegateLabel: "Growth", signature: "0xabcd" });
    reg.close();
  });
});
