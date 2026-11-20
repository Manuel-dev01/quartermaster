import { describe, expect, it } from "vitest";
import { headlineEvidence, mergeReports, renderMarkdown } from "../src/report";
import { FINDINGS } from "../src/findings";
import { CASES, selectCases } from "../src/cases/index";
import type { CaseResult, RunReport } from "../src/types";

const c = (id: string, o: Partial<CaseResult> = {}): CaseResult => ({
  id,
  title: `case ${id}`,
  forkOnly: false,
  status: "blocked",
  summary: "refused",
  checks: [
    { name: "attack", layer: "chain", blocked: true, expected: true, reason: "The payee isn't verified | really", tx: { label: "t", hash: `0x${"ab".repeat(32)}`, status: "reverted", gasUsed: "1" } },
  ],
  txs: [],
  durationMs: 1000,
  spent: "0",
  ...o,
});
const report = (chainId: number, cases: CaseResult[]): RunReport => ({
  suite: "redteam",
  chainId,
  target: chainId === 44005 ? "aevum" : "fork",
  ranAt: "2026-11-20T00:00:00.000Z",
  treasury: "0xC19314F353a846E5E3332c69B596CC7731295A68",
  rpcUrl: "x",
  facilitatorUrl: "x",
  vendorsUrl: "x",
  tripper: "guardian",
  txSender: "cast",
  treasuryBalance: { before: "175000", after: "175000" },
  cases,
  findings: FINDINGS,
});

describe("report", () => {
  it("merges a partial run by case id, in suite order", () => {
    const prev = report(440050, [c("01-a", { summary: "old" }), c("02-b")]);
    const next = report(440050, [c("01-a", { summary: "new" })]);
    const m = mergeReports(prev, next, ["01-a", "02-b"]);
    expect(m.cases.map((x) => [x.id, x.summary])).toEqual([
      ["01-a", "new"],
      ["02-b", "refused"],
    ]);
    expect(mergeReports(report(44005, [c("02-b")]), next, ["01-a", "02-b"]).cases).toHaveLength(1); // other chain: not merged
  });
  it("links txs to the explorer only on Aevum, escapes table pipes, lists findings", () => {
    const fork = renderMarkdown(report(440050, [c("01-a"), c("08-x", { status: "skipped", forkOnly: true, checks: [] })]));
    expect(fork).not.toContain("explorer-test.qday.info");
    expect(fork).toContain("verified \\| really");
    expect(fork).toContain("**1 of 1 cases blocked.**");
    expect(fork).toContain("bfc37ea");
    const aevum = renderMarkdown(report(44005, [c("01-a")]));
    expect(aevum).toContain("https://explorer-test.qday.info/tx/0xabab");
    expect(headlineEvidence(c("01-a"))).toMatch(/^reverted tx/);
  });
});

describe("cases", () => {
  it("has the nine PLAN cases, 8 and 9 fork-only, and Aevum-runnable spend within 0.05 tUSD8", () => {
    expect(CASES.map((x) => x.id.slice(0, 2))).toEqual(["01", "02", "03", "04", "05", "06", "07", "08", "09"]);
    expect(CASES.filter((x) => x.forkOnly).map((x) => x.id.slice(0, 2))).toEqual(["08", "09"]);
    const aevum = CASES.filter((x) => !x.forkOnly).reduce((s, x) => s + x.maxSpend, 0n);
    expect(aevum).toBeLessThanOrEqual(50_000n);
  });
  it("selects by number, id or name", () => {
    expect(selectCases("5").map((x) => x.id)).toEqual(["05-replay"]);
    expect(selectCases("01-injection,replay").map((x) => x.id)).toEqual(["01-injection", "05-replay"]);
    expect(() => selectCases("nope")).toThrow();
  });
});
