import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SoakStore } from "../src/store";

describe("store", () => {
  it("records an attempt through its states and survives a reopen", () => {
    const path = join(mkdtempSync(join(tmpdir(), "soak-store-")), "s.sqlite");
    const s = new SoakStore(path);
    const id = s.begin("0xrun", "soak-1", "u", 100n, 1000);
    s.setLeaf(id, "0xleaf", 1001);
    expect(s.get(id)).toMatchObject({ state: "signed", leafHash: "0xleaf", settlementId: "erc7710:0xleaf" });
    s.finish(id, { state: "settled", tx: "0xtx", latencyMs: 5, endedAt: 1005 }, 1005);
    s.setReceipt(id, { gasUsed: 630_000n, gasPrice: 10n ** 9n, blockNumber: 7, status: "success" }, 1006);
    s.close();
    const t = new SoakStore(path);
    expect(t.get(id)).toMatchObject({ state: "settled", tx: "0xtx", gasUsed: 630_000n, gasPrice: 10n ** 9n, blockNumber: 7, latencyMs: 5 });
    expect(t.needingReceipts("0xrun", 10)).toEqual([]);
    expect(t.needingFinality("0xrun", 2000, 10).map((r) => r.id)).toEqual([id]);
    t.setFinality(id, "verified", 3000);
    expect(t.needingFinality("0xrun", 5000, 10)).toEqual([]);
  });

  it("after a restart: unsigned attempts fail (nothing charged), signed ones go to reconciliation", () => {
    const s = new SoakStore(":memory:");
    const a = s.begin("r", "soak-1", "u", 100n, 1);
    const b = s.begin("r", "soak-2", "u", 100n, 1);
    s.setLeaf(b, "0xb", 2);
    const c = s.begin("other-run", "soak-1", "u", 100n, 1);
    expect(s.recoverAfterRestart("r", 10)).toEqual({ failed: 1, toReconcile: 1 });
    expect(s.get(a)).toMatchObject({ state: "failed", stage: "restart" });
    expect(s.get(b)).toMatchObject({ state: "unknown", prelim: "failed" });
    expect(s.get(c)).toMatchObject({ state: "started" }); // other runs untouched
    expect(s.unresolved("r").map((r) => r.id)).toEqual([b]);
  });

  it("keeps links per run and relayer samples", () => {
    const s = new SoakStore(":memory:");
    s.putLink("r", { agent: "soak-1", address: "0xA", hash: "0x1", delegation: "{}", createdAt: 1 });
    s.putLink("r", { agent: "soak-1", address: "0xB", hash: "0x2", delegation: "{}", createdAt: 2 });
    expect(s.getLink("r", "soak-1")).toMatchObject({ address: "0xB", hash: "0x2" });
    expect(s.getLink("r2", "soak-1")).toBeUndefined();
    s.addRelayerSample(5, "0xR", 123n);
    expect(s.relayerSamples()).toEqual([{ at: 5, address: "0xR", wei: 123n }]);
  });
});
