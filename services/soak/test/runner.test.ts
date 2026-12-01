import { describe, expect, it } from "vitest";
import { getAddress, keccak256, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { DelegateSigner, PayResult } from "@quartermaster/sdk";
import { delegationHash, delegationTypedData, type Delegation } from "@quartermaster/x402-aevum";
import { readConfig, type SoakConfig } from "../src/config";
import type { RootFile } from "../src/root";
import { SoakRunner, capturingSigner, classifyFailure, type AgentHandle, type FacilitatorPort, type Payer, type SettlementLookup } from "../src/runner";
import { SoakStore } from "../src/store";

const DM = "0xD2cB139905fbe06fc8770905D8ba3d77D9e98008" as Address;
const TREASURY = "0xC19314F353a846E5E3332c69B596CC7731295A68" as Address;
const FAC = "0x1dD58Fb4531b58DC4C84b7bEB2F4F693eEBF5ACD" as Address;
const ROOT_HASH = keccak256(toHex("root")) as Hex;

function cfgWith(over: Record<string, string> = {}): SoakConfig {
  return readConfig({
    QM_SOAK_SIGNER_TOKEN: "t".repeat(30),
    QM_SOAK_VENDORS_URL: "http://vendors.test",
    QM_SOAK_INTERVAL_MS: "1",
    QM_SOAK_JITTER: "0",
    QM_SOAK_BACKOFF_MS: "1",
    QM_SOAK_BACKOFF_MAX_MS: "2",
    QM_SOAK_PAUSE_CHECK_MS: "5",
    QM_SOAK_RECONCILE_MS: "5",
    QM_SOAK_RECEIPTS_MS: "5",
    QM_SOAK_RELAYER_MS: "5",
    QM_SOAK_FINALITY_MS: "5",
    QM_SOAK_RECONCILE_GRACE_MS: "50",
    ...over,
  });
}

const root: RootFile = { chainId: 440050, mode: "tree", treasury: TREASURY, lead: getAddress("0x00000000000000000000000000000000000000aa"), roots: [], hash: ROOT_HASH, createdAt: "" };

function agent(name: string): AgentHandle {
  const acct = privateKeyToAccount(generatePrivateKey());
  return { name, address: acct.address, signer: acct as unknown as DelegateSigner, chain: [], linkHash: "0x00" };
}

/** Signs a leaf exactly as the SDK would (EIP-712 Delegation), then answers with `outcome`. */
function payer(outcome: (n: number, leaf: Hex) => PayResult | Promise<PayResult>, delayMs = 2): Payer & { calls: number } {
  const f = (async (a: AgentHandle, _url: string, o: { signer: DelegateSigner }) => {
    const n = ++f.calls;
    const leaf: Omit<Delegation, "signature"> = { delegate: FAC, delegator: a.address, authority: keccak256(toHex(`p${n}`)), caveats: [], salt: BigInt(n) };
    await o.signer.signTypedData(delegationTypedData(leaf, 440050, DM) as never);
    await new Promise((r) => setTimeout(r, delayMs));
    return outcome(n, delegationHash(leaf));
  }) as unknown as Payer & { calls: number };
  f.calls = 0;
  return f;
}

const ok = (n: number, leaf: Hex, amount = 100n): PayResult =>
  ({ ok: true, status: 200, body: {}, tx: keccak256(toHex(`tx${n}`)), settlementId: `erc7710:${leaf}`, amount, payTo: FAC, agentId: 1n, leafHash: leaf, purpose: "0x", payment: {}, requirement: {}, settlement: { success: true } }) as never;

function facilitator(lookup: (id: string) => SettlementLookup = () => ({ found: false }), wei = 10n ** 18n): FacilitatorPort & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    settlement: async (id) => (asked.push(id), lookup(id)),
    health: async () => ({ relayer: FAC, relayerGasWei: wei }),
  };
}
const chain = { receipt: async () => ({ gasUsed: 630_000n, effectiveGasPrice: 10n ** 9n, blockNumber: 9n, status: "success" }) };

function runner(cfg: SoakConfig, pay: Payer, fac: FacilitatorPort = facilitator(), agents = [agent("soak-1"), agent("soak-2"), agent("soak-3")], store = new SoakStore(":memory:")) {
  return { store, r: new SoakRunner({ cfg, store, root, agents, pay, facilitator: fac, chain, chainId: 440050, leadName: "soak-lead" }) };
}

describe("capturingSigner", () => {
  it("records the leaf's delegation hash (the facilitator's settlement id) when the agent signs it", async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const seen: Hex[] = [];
    const s = capturingSigner(acct as unknown as DelegateSigner, (h) => seen.push(h));
    const leaf = { delegate: FAC, delegator: acct.address, authority: ROOT_HASH, caveats: [], salt: 5n };
    const sig = await s.signTypedData(delegationTypedData(leaf, 440050, DM) as never);
    expect(sig).toBe(await acct.signTypedData(delegationTypedData(leaf, 440050, DM)));
    expect(seen).toEqual([delegationHash(leaf)]);
    // someone else's delegation (not the agent's own leaf) isn't recorded
    await s.signTypedData(delegationTypedData({ ...leaf, delegator: FAC }, 440050, DM) as never);
    expect(seen).toHaveLength(1);
  });
});

describe("classifyFailure", () => {
  const f = (p: Record<string, unknown>) => ({ ok: false, reason: "r", ...p }) as never;
  it("maps each kind of non-success to an outcome", () => {
    expect(classifyFailure(f({ stage: "policy" }), false)).toEqual({ state: "refused" });
    expect(classifyFailure(f({ stage: "free", status: 503 }), false)).toEqual({ state: "failed" });
    expect(classifyFailure(f({ stage: "settlement", status: 402, settlement: { success: false, status: "pending" } }), true)).toEqual({ state: "pending", prelim: "failed" });
    expect(classifyFailure(f({ stage: "seller", status: 402, body: { status: "pending" } }), true)).toEqual({ state: "pending", prelim: "failed" });
    expect(classifyFailure(f({ stage: "seller", status: 402, body: { invalidReason: "x" } }), true)).toEqual({ state: "refused" });
    expect(classifyFailure(f({ stage: "settlement", status: 402, settlement: { success: false, errorReason: "reverted" } }), true)).toEqual({ state: "failed" });
    // the facilitator's rate limiter is transient: a failure with backoff, never a refusal that could halt an agent
    expect(classifyFailure(f({ stage: "seller", status: 402, body: { invalidReason: "rate_limited" } }), true)).toEqual({ state: "failed" });
    expect(classifyFailure(f({ stage: "settlement", status: 402, settlement: { success: false, errorReason: "rate_limited" } }), true)).toEqual({ state: "failed" });
    expect(classifyFailure(f({ stage: "seller", status: 500 }), true)).toEqual({ state: "unknown", prelim: "failed" });
    expect(classifyFailure(f({ stage: "seller", status: 500 }), false)).toEqual({ state: "failed" });
  });
});

describe("SoakRunner", () => {
  it("pays steadily across agents and stops exactly at the max count, with gas from receipts", async () => {
    const pay = payer((n, leaf) => ok(n, leaf), 15);
    const { r, store } = runner(cfgWith({ QM_SOAK_MAX_COUNT: "12" }), pay);
    await r.start();
    expect(r.state).toBe("done");
    expect(pay.calls).toBe(12); // payments in flight count as reserved: never a 13th
    await r.receiptsOnce();
    const st = r.stats();
    expect(st.counts).toMatchObject({ attempts: 12, settled: 12, refused: 0, failed: 0, unresolved: 0 });
    expect(new Set(store.rows(ROOT_HASH).map((x) => x.agent))).toEqual(new Set(["soak-1", "soak-2", "soak-3"]));
    expect(store.rows(ROOT_HASH).every((x) => x.leafHash && x.settlementId === `erc7710:${x.leafHash}`)).toBe(true);
    expect(st.gas).toMatchObject({ receipts: 12, perPayment: 630_000, tqdaySpent: "0.00756" });
    expect(st.tusd8.spentAtomic).toBe("1200");
    expect(st.relayer.samples).toBeGreaterThan(0);
    await r.close();
  });

  it("stops at the gas budget, measured from receipts", async () => {
    const pay = payer((n, leaf) => ok(n, leaf));
    // 630k gas at 1 gwei = 0.00063 tQDAY per payment: a 0.002 budget allows 3
    const { r } = runner(cfgWith({ QM_SOAK_MAX_GAS: "0.002", QM_SOAK_GAS_ESTIMATE: "630000", QM_SOAK_RECEIPTS_MS: "1" }), pay, facilitator(), [agent("soak-1")]);
    await r.start();
    expect(r.state).toBe("done");
    expect(r.stateReason).toMatch(/gas budget/);
    expect(pay.calls).toBe(3);
    await r.close();
  });

  it("stops at the spending limit, using the vendor's real price", async () => {
    const pay = payer((n, leaf) => ok(n, leaf, 40n));
    const { r } = runner(cfgWith({ QM_SOAK_MAX_SPEND: "0.0002", QM_SOAK_MAX_PRICE: "0.0001" }), pay, facilitator(), [agent("soak-1")]);
    await r.start();
    expect(r.state).toBe("done");
    expect(r.stateReason).toMatch(/spending limit/);
    expect(r.stats().tusd8.spentAtomic).toBe("200"); // 5 × 40
    await r.close();
  });

  it("halts an agent after two refusals in a row, and stops when every agent is halted", async () => {
    const pay = payer(() => ({ ok: false, stage: "policy", reason: "Can't spend: the delegation was revoked." }));
    const { r } = runner(cfgWith(), pay);
    await r.start();
    expect(r.state).toBe("stopped");
    expect(r.stateReason).toMatch(/halted/);
    expect(pay.calls).toBe(6);
    expect(r.agentStatus().every((a) => a.halted)).toBe(true);
    expect(r.stats().counts.refused).toBe(6);
    await r.close();
  });

  it("a signer refusal is a refusal (with its code); a signer RPC failure is an error, not a refusal", async () => {
    const refusal = Object.assign(new Error("The signer refused: over cap"), { name: "SignerRefusal", code: "over-budget" });
    const flaky = Object.assign(new Error("rpc"), { name: "SignerRefusal", code: "budget-unavailable" });
    let i = 0;
    const pay: Payer = async () => {
      throw ++i === 1 ? flaky : refusal;
    };
    const { r, store } = runner(cfgWith({ QM_SOAK_MAX_ERRORS: "3" }), pay, facilitator(), [agent("soak-1")]);
    await r.start();
    const rows = store.rows(ROOT_HASH);
    expect(rows[0]).toMatchObject({ state: "failed", code: "budget-unavailable" });
    expect(rows[1]).toMatchObject({ state: "refused", code: "over-budget", stage: "signer" });
    expect(r.state).toBe("stopped");
    await r.close();
  });

  it("never re-pays a pending settlement: it reconciles it with the facilitator's ledger", async () => {
    const pay = payer((_n, _leaf) => ({ ok: false, stage: "settlement", status: 402, reason: "Payment sent, not yet confirmed.", settlement: { success: false, status: "pending" } }) as never);
    const settledTx = keccak256(toHex("late"));
    let settled = false;
    const fac = facilitator((_id) => (settled ? { found: true, state: "settled", transaction: settledTx, blockNumber: 77, finality: "virtual", errorMessage: null, amount: "100", updatedAt: new Date().toISOString() } : { found: true, state: "submitted", transaction: null, blockNumber: null, finality: null, errorMessage: null, amount: "100", updatedAt: null }));
    const { r, store } = runner(cfgWith({ QM_SOAK_MAX_COUNT: "1" }), pay, fac, [agent("soak-1")]);
    const id = (await r.payOnce())!;
    expect(store.get(id)).toMatchObject({ state: "pending" });
    expect(r.decide()).toMatchObject({ action: "wait" }); // the one allowed payment is reserved by the pending one
    await r.reconcileOnce();
    expect(store.get(id)).toMatchObject({ state: "pending" });
    settled = true;
    await r.reconcileOnce();
    expect(store.get(id)).toMatchObject({ state: "settled", tx: settledTx, reconciled: true, blockNumber: 77, finality: "virtual" });
    expect(fac.asked.every((x) => x === store.get(id)!.settlementId)).toBe(true);
    expect(pay.calls).toBe(1);
    expect(r.decide()).toMatchObject({ action: "stop", done: true });
  });

  it("an interrupted payment the facilitator never saw is abandoned after the grace period (nothing charged)", async () => {
    const pay = payer(() => {
      throw new Error("socket hang up");
    });
    const { r, store } = runner(cfgWith({ QM_SOAK_RECONCILE_GRACE_MS: "40" }), pay, facilitator(), [agent("soak-1")]);
    const id = (await r.payOnce())!;
    expect(store.get(id)).toMatchObject({ state: "unknown", prelim: "failed" });
    expect(store.get(id)!.reason).toMatch(/after signing/);
    await r.reconcileOnce();
    expect(store.get(id)!.state).toBe("unknown");
    await new Promise((res) => setTimeout(res, 60));
    await r.reconcileOnce();
    expect(store.get(id)).toMatchObject({ state: "abandoned", reconciled: true });
    expect(store.get(id)!.reason).toMatch(/nothing was charged/);
  });

  it("an error before signing fails at once (nothing to reconcile) and backs off", async () => {
    const pay: Payer = async () => {
      throw new Error("fetch failed");
    };
    const { r, store } = runner(cfgWith({ QM_SOAK_BACKOFF_MS: "60000" }), pay, facilitator(), [agent("soak-1")]);
    const id = (await r.payOnce())!;
    expect(store.get(id)).toMatchObject({ state: "failed", stage: "client", leafHash: null });
    expect(r.decide()).toMatchObject({ action: "wait", reason: "Backing off after errors." });
  });

  it("pauses while the relayer is low and resumes once it's topped up", async () => {
    let wei = 10n ** 16n;
    const fac: FacilitatorPort = { settlement: async () => ({ found: false }), health: async () => ({ relayer: FAC, relayerGasWei: wei }) };
    const pay = payer((n, leaf) => ok(n, leaf));
    const { r } = runner(cfgWith({ QM_SOAK_MAX_COUNT: "2" }), pay, fac, [agent("soak-1")]);
    const running = r.start();
    await new Promise((res) => setTimeout(res, 60));
    expect(r.state).toBe("paused");
    expect(r.stateReason).toMatch(/relayer is low/);
    expect(pay.calls).toBe(0);
    wei = 10n ** 18n;
    await running;
    expect(r.state).toBe("done");
    expect(pay.calls).toBe(2);
    await r.close();
  });

  it("restarting resumes the run: settled payments count, signed-but-unknown ones are reconciled", async () => {
    const store = new SoakStore(":memory:");
    const a = agent("soak-1");
    const first = runner(cfgWith({ QM_SOAK_MAX_COUNT: "3" }), payer((n, leaf) => ok(n, leaf)), facilitator(), [a], store);
    await first.r.payOnce();
    await first.r.payOnce();
    const dangling = store.begin(ROOT_HASH, "soak-1", "u", 100n, Date.now());
    store.setLeaf(dangling, "0xdead", Date.now());
    await first.r.close();
    const pay2 = payer((n, leaf) => ok(100 + n, leaf));
    const fac = facilitator((id) => (id === "erc7710:0xdead" ? { found: true, state: "settled", transaction: "0xabc", blockNumber: 1, finality: null, errorMessage: null, amount: "100", updatedAt: new Date().toISOString() } : { found: false }));
    const second = runner(cfgWith({ QM_SOAK_MAX_COUNT: "3" }), pay2, fac, [a], store);
    await second.r.start();
    expect(store.get(dangling)).toMatchObject({ state: "settled", tx: "0xabc", reconciled: true });
    expect(second.r.stats().counts.settled).toBe(3);
    expect(pay2.calls).toBe(0); // the reconciled one was the third
    await second.r.close();
  });
});
