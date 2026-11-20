import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IllegalTransitionError, Ledger, TRANSITIONS, canTransition, eip3009Key, erc7710Key, statusOf, type LedgerState } from "../../src";

const row = (id: string) => ({
  id,
  method: "eip3009" as const,
  payer: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const,
  payTo: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const,
  asset: "0x456569838f1d43009A91ebA4263147Afd7233483" as const,
  amount: "10000",
  network: "eip155:440050",
  payload: "{}",
  requirements: "{}",
  validBefore: 2_000_000_000,
  startBlock: "100",
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("ledger keys", () => {
  it("are case-normalised so the same payment always maps to one row", () => {
    expect(eip3009Key("0xAbC0000000000000000000000000000000000001", "0xAA")).toBe(eip3009Key("0xabc0000000000000000000000000000000000001", "0xaa"));
    expect(erc7710Key("0xAB")).toBe("erc7710:0xab");
  });
});

describe("state machine", () => {
  it("only allows forward moves, and failed → received for a reconciled retry", () => {
    expect(canTransition("received", "verified")).toBe(true);
    expect(canTransition("verified", "submitted")).toBe(true);
    expect(canTransition("submitted", "sequenced")).toBe(true);
    expect(canTransition("sequenced", "settled")).toBe(true);
    expect(canTransition("failed", "received")).toBe(true);
    expect(canTransition("received", "submitted")).toBe(false); // can't skip verify
    expect(canTransition("settled", "failed")).toBe(false);
    expect(canTransition("sequenced", "submitted")).toBe(false);
    expect(TRANSITIONS.settled).toEqual([]);
  });

  it("maps ledger states to the user-facing status chain", () => {
    const s = (state: LedgerState, finality: "sequenced" | "virtual" | "verified" | null = null) => statusOf({ state, finality });
    expect([s("received"), s("verified"), s("submitted"), s("sequenced"), s("settled"), s("settled", "verified"), s("failed")]).toEqual([
      "signed",
      "signed",
      "submitted",
      "sequenced",
      "sequenced",
      "verified",
      "failed",
    ]);
  });
});

describe("Ledger", () => {
  it("begin is idempotent: the second call returns the first row untouched", () => {
    const l = new Ledger();
    const a = l.begin(row("k1"));
    expect(a.created).toBe(true);
    l.transition("k1", "verified");
    const b = l.begin({ ...row("k1"), amount: "999" });
    expect(b.created).toBe(false);
    expect(b.record.state).toBe("verified");
    expect(b.record.amount).toBe("10000");
  });

  it("walks the happy path, records every step, and rejects illegal moves atomically", () => {
    let t = 1_000;
    const l = new Ledger(":memory:", () => t++);
    l.begin(row("k"));
    l.transition("k", "verified");
    l.transition("k", "submitted", { txHash: "0x01", rawTx: "0x02", relayerNonce: 7, attempts: 1 }, "signed");
    l.transition("k", "sequenced", { blockNumber: "123" });
    expect(() => l.transition("k", "received")).toThrow(IllegalTransitionError);
    const r = l.transition("k", "settled", { settledBy: "self", finality: "sequenced" });
    expect(r).toMatchObject({ state: "settled", txHash: "0x01", rawTx: "0x02", relayerNonce: 7, attempts: 1, blockNumber: "123", settledBy: "self" });
    expect(l.events("k").map((e) => e.state)).toEqual(["received", "verified", "submitted", "sequenced", "settled"]);
    expect(() => l.transition("k", "failed")).toThrow(/can't go from settled to failed/);
    expect(l.get("k")!.state).toBe("settled");
    expect(() => l.transition("nope", "verified")).toThrow(/No settlement/);
  });

  it("lists pending rows and finds rows by tx hash", () => {
    const l = new Ledger();
    for (const id of ["a", "b", "c"]) l.begin(row(id));
    l.transition("a", "verified");
    l.transition("a", "submitted", { txHash: "0xaa" });
    l.transition("b", "failed", { errorReason: "insufficient_funds", errorMessage: "no money" });
    expect(l.listByState(["submitted", "sequenced"]).map((r) => r.id)).toEqual(["a"]);
    expect(l.findByTx("0xaa")!.id).toBe("a");
    expect(l.get("b")).toMatchObject({ state: "failed", errorReason: "insufficient_funds", errorMessage: "no money" });
  });

  it("survives a restart (file-backed)", () => {
    const dir = mkdtempSync(join(tmpdir(), "qm-ledger-"));
    dirs.push(dir);
    const path = join(dir, "sub", "ledger.sqlite");
    const l1 = new Ledger(path);
    l1.begin(row("persist"));
    l1.transition("persist", "verified");
    l1.transition("persist", "submitted", { txHash: "0xbeef", rawTx: "0xcafe", relayerNonce: 3 });
    l1.close();
    const l2 = new Ledger(path);
    expect(l2.get("persist")).toMatchObject({ state: "submitted", txHash: "0xbeef", rawTx: "0xcafe", relayerNonce: 3 });
    expect(l2.begin(row("persist")).created).toBe(false);
    l2.close();
  });
});
