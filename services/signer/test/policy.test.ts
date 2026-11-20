import { describe, expect, it } from "vitest";
import { delegationHash, delegationTypedData, TUSD8, type Delegation, type UnsignedDelegation } from "@quartermaster/x402-aevum";
import type { Budget } from "@quartermaster/sdk";
import { DEFAULT_POLICY, checkDelegation, parseDelegationRequest, type AgentPolicy, type Verdict } from "../src/policy";
import {
  CHAIN_ID,
  FACILITATOR,
  NOW,
  OTHER_TREASURY,
  TREASURY,
  blockedBudget,
  child,
  dep,
  env,
  growth,
  leaf,
  okBudget,
  periodCaveat,
  research,
  rootGrant,
  signed,
  sub,
} from "./fixtures";

const root = rootGrant();
const mid = signed(child(root, research.address, { cap: 3_000_000n, expiresAt: NOW + 86_400n }));
const known = new Map<string, Delegation>([root, mid].map((d) => [delegationHash(d).toLowerCase(), d]));
const lookup = (h: string) => known.get(h.toLowerCase());

async function check(c: UnsignedDelegation, o: { agent?: `0x${string}`; policy?: Partial<AgentPolicy>; budget?: Budget | (() => Promise<Budget>); extra?: Delegation[] } = {}): Promise<Verdict> {
  for (const d of o.extra ?? []) known.set(delegationHash(d).toLowerCase(), d);
  const budget = o.budget ?? okBudget();
  return checkDelegation({
    env,
    policy: { ...DEFAULT_POLICY, ...o.policy },
    agent: o.agent ?? c.delegator,
    child: c,
    lookup,
    budgetOf: typeof budget === "function" ? budget : async () => budget,
  });
}

const refusal = async (p: Promise<Verdict>, code: string, reason: RegExp) => {
  const v = await p;
  expect(v.ok).toBe(false);
  if (v.ok) return;
  expect(v.code).toBe(code);
  expect(v.reason).toMatch(reason);
  expect(v.reason.length).toBeGreaterThan(20);
};

describe("typed-data parsing", () => {
  it("accepts a Delegation under our DelegationManager and rebuilds it", () => {
    const c = leaf(mid, 10_000n);
    const p = parseDelegationRequest(JSON.parse(JSON.stringify(delegationTypedData(c, CHAIN_ID, dep.KernelDelegationManager), (_k, v) => (typeof v === "bigint" ? v.toString() : v))), env);
    expect(p.ok).toBe(true);
    if (p.ok) expect(delegationHash(p.child)).toBe(delegationHash(c));
  });
  it("refuses other typed data and other domains", () => {
    const c = leaf(mid, 10_000n);
    const td = delegationTypedData(c, CHAIN_ID, dep.KernelDelegationManager);
    const r1 = parseDelegationRequest({ ...td, primaryType: "TransferWithAuthorization" }, env);
    expect(r1).toMatchObject({ ok: false, code: "bad-request" });
    expect(parseDelegationRequest({ ...td, domain: { ...td.domain, chainId: 1 } }, env)).toMatchObject({ ok: false, code: "wrong-domain", reason: expect.stringMatching(/chain 1/) });
    expect(parseDelegationRequest({ ...td, domain: { ...td.domain, verifyingContract: TUSD8.address } }, env)).toMatchObject({ ok: false, code: "wrong-domain" });
    expect(parseDelegationRequest({ ...td, domain: { ...td.domain, name: "USD Coin" } }, env)).toMatchObject({ ok: false, code: "wrong-domain" });
  });
});

describe("pre-sign policy", () => {
  it("signs a narrower redelegation and an in-limit payment leaf", async () => {
    const r = await check(child(root, sub.address, { cap: 500_000n }), { agent: growth.address });
    expect(r).toMatchObject({ ok: true, kind: "redelegation", realm: TREASURY });
    const p = await check(leaf(mid, 10_000n));
    expect(p).toMatchObject({ ok: true, kind: "payment" });
    if (p.ok) expect(p.chain.map(delegationHash)).toEqual([delegationHash(mid), delegationHash(root)]);
  });

  it("not-delegator: the agent can only sign as itself", () =>
    refusal(check(leaf(mid, 10_000n), { agent: growth.address }), "not-delegator", /delegator is .* not this agent/));

  it("root-grant: agents can't sign root grants", async () => {
    const { signature: _s, ...r } = rootGrant();
    await refusal(check({ ...r, delegator: growth.address }, { agent: growth.address }), "root-grant", /only the treasury/);
  });

  it("unknown-caveat: only our deployed enforcers", () =>
    refusal(check(child(mid, sub.address, { extra: [{ enforcer: "0x000000000000000000000000000000000000dEaD", terms: "0x", args: "0x" }] })), "unknown-caveat", /isn't one of Quartermaster's/));

  it("unknown-parent: the parent must be registered", async () => {
    const orphan = signed(child(rootGrant(), research.address));
    await refusal(check(leaf(orphan, 10_000n)), "unknown-parent", /Register the agent's grant/);
  });

  it("not-parent-delegate: the parent must have been granted to this agent", () =>
    refusal(check({ ...leaf(mid, 10_000n), delegator: sub.address }, { agent: sub.address }), "not-parent-delegate", /was granted to .*, not this agent/));

  it("breaker-dropped: every link keeps the circuit breaker", () =>
    refusal(check(child(mid, sub.address, { realm: null })), "breaker-dropped", /guardian couldn't freeze it/));

  it("breaker-realm-mismatch: the breaker must govern the same treasury", () =>
    refusal(check(leaf(mid, 10_000n, { realm: OTHER_TREASURY })), "breaker-realm-mismatch", /belongs to treasury/));

  it("payee-dropped: some link must require verified payees", async () => {
    const bare = rootGrant({ payee: false });
    const m = signed(child(bare, research.address));
    await refusal(check(leaf(m, 10_000n), { extra: [bare, m] }), "payee-dropped", /could pay anyone/);
  });

  it("no-cap and wrong-token", async () => {
    await refusal(check(child(mid, sub.address, { cap: null })), "no-cap", /no spending cap/);
    await refusal(check(child(mid, sub.address, { token: "0x000000000000000000000000000000000000beef" })), "wrong-token", /not tUSD8/);
  });

  it("over-parent-cap: the child can't exceed any ancestor's cap", () =>
    refusal(check(child(mid, sub.address, { cap: 3_000_001n })), "over-parent-cap", /more than the parent allows \(3 tUSD8\)/));

  it("expiry: required on redelegations, in the future, and within the parent's", async () => {
    await refusal(check(child(mid, sub.address, { expiresAt: null })), "no-expiry", /must expire/);
    await refusal(check(child(mid, sub.address, { expiresAt: NOW - 1n })), "already-expired", /in the past/);
    await refusal(check(child(mid, sub.address, { expiresAt: NOW + 86_401n })), "outlives-parent", /after its parent/);
  });

  it("over-parent-period: the rate limit can't be looser than the parent's", async () => {
    const pr = rootGrant({ period: { amount: 1_000_000n, periodSeconds: 86_400n } });
    await refusal(
      check(child(pr, sub.address, { extra: [periodCaveat(2_000_000n, 86_400n)] }), { agent: growth.address, extra: [pr] }),
      "over-parent-period",
      /looser than the parent's/,
    );
    const ok = await check(child(pr, sub.address, { extra: [periodCaveat(500_000n, 86_400n)] }), { agent: growth.address });
    expect(ok.ok).toBe(true);
  });

  it("over-payment-limit: leaves above the agent's per-payment limit", () =>
    refusal(check(leaf(mid, 2_500_000n), { policy: { perPaymentLimit: 2_000_000n } }), "over-payment-limit", /2.5 tUSD8.*per-payment limit \(2 tUSD8\)/));

  it("a delegation to the facilitator without a Redeemer caveat is still a payment", async () => {
    const c = child(mid, FACILITATOR, { cap: 2_500_000n });
    await refusal(check(c, { policy: { perPaymentLimit: 2_000_000n } }), "over-payment-limit", /per-payment limit/);
  });

  it("redelegation rules: not allowed, or above the agent's redelegation limit", async () => {
    await refusal(check(child(mid, sub.address), { policy: { allowRedelegation: false } }), "redelegation-not-allowed", /isn't allowed to hand its budget on/);
    await refusal(check(child(mid, sub.address, { cap: 600_000n }), { policy: { maxRedelegationCap: 500_000n } }), "over-redelegation-limit", /redelegation limit/);
  });

  it("budget-blocked: revoked, expired, tripped or quarantined anywhere in the chain", () =>
    refusal(check(leaf(mid, 10_000n), { budget: blockedBudget("link 2 (0x3Ab772…): the paying agent is quarantined") }), "budget-blocked", /paying agent is quarantined/));

  it("over-budget: the cap is more than is left", () =>
    refusal(check(leaf(mid, 20_000n), { budget: okBudget(15_000n) }), "over-budget", /more than the budget left \(0.015 tUSD8\)/));

  it("budget-unavailable: an RPC failure refuses (fail closed)", () =>
    refusal(check(leaf(mid, 10_000n), { budget: () => Promise.reject(new Error("timeout")) }), "budget-unavailable", /couldn't read the budget/));

  it("refusals carry the delegation hash and the realm for the watchtower", async () => {
    const c = leaf(mid, 2_500_000n);
    const v = await check(c, { policy: { perPaymentLimit: 1n } });
    expect(v).toMatchObject({ ok: false, delegationHash: delegationHash(c), realm: TREASURY });
  });
});
