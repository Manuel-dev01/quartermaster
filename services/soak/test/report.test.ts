import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderMarkdown, writeReport } from "../src/report";
import { createServer } from "../src/server";
import { computeStats } from "../src/stats";
import type { PaymentRow } from "../src/store";

const rows: PaymentRow[] = Array.from({ length: 3 }, (_, i) => ({
  id: i + 1, run: "0xrun", agent: "soak-1", url: "u", state: "settled", prelim: null, amount: 100n, leafHash: "0xl", settlementId: "erc7710:0xl",
  tx: `0x${(i + 1).toString(16).padStart(64, "0")}`, blockNumber: 1, gasUsed: 500_000n, gasPrice: 10n ** 9n, receiptStatus: "success", finality: "verified",
  stage: null, reason: null, code: null, latencyMs: 9000, reconciled: false, startedAt: 1_700_000_000_000 + i * 86_400, endedAt: 1_700_000_000_000 + i * 86_400 + 9000,
}));
const st = computeStats({ chainId: 44005, run: "0xrun", treasury: "0xT", lead: null, mode: "flat", resourceUrl: "https://b/vendors/marketdata/tick", state: "done", stateReason: "Reached the target" }, rows, [], []);

describe("report and API", () => {
  it("renders the evidence page with explorer links and writes .md and .json", () => {
    const md = renderMarkdown(st);
    expect(md).toContain("# Phase 5 soak on Aevum (chain 44005)");
    expect(md).toContain("| **Settled payments** | **3** (0 confirmed by reconciliation) |");
    expect(md).toContain("treasury → agent (2 links)");
    expect(md).toContain("(https://explorer-test.qday.info/tx/0x0000000000");
    expect(md).toContain("p50 9.0 s, p95 9.0 s");
    const dir = mkdtempSync(join(tmpdir(), "soak-report-"));
    const out = writeReport(st, dir);
    expect(out.md).toMatch(/soak-44005\.md$/);
    expect(JSON.parse(readFileSync(out.json, "utf8")).counts.settled).toBe(3);
  });

  it("serves /health and /stats read-only", async () => {
    let ok = true;
    const server = createServer({ health: () => ({ ok, state: ok ? "running" : "not-live", reason: ok ? undefined : "set QM_SOAK_LIVE=1" }), stats: () => st });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect((await fetch(`${base}/health`)).status).toBe(200);
    ok = false;
    const h = await fetch(`${base}/health`);
    expect(h.status).toBe(503);
    expect(await h.json()).toMatchObject({ state: "not-live" });
    expect(((await (await fetch(`${base}/stats`)).json()) as { counts: { settled: number } }).counts.settled).toBe(3);
    expect((await fetch(`${base}/stats`, { method: "POST" })).status).toBe(405);
    server.close();
  });
});
