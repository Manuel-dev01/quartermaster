/** The three closed gaps: vendor reputation, revoke from the drawer, and the setup wizard's first budget. */
import { describe, expect, it } from "vitest";
import { Vendor } from "@quartermaster/api";
import { createGatewayClient } from "../src/lib/api";
import { mockFetch } from "../src/mocks/gateway";
import { reputationOf } from "../src/components/qm/util";
import { confirmMatches } from "../src/components/qm/console";
import { privateKeyToAccount } from "viem/accounts";
import { keccak256, toHex, type Address } from "viem";
import { loadFirstBudget, payFirst, signFirstBudget } from "../src/lib/firstBudget";

const client = () => createGatewayClient({ baseUrl: "http://mock.gateway", fetch: mockFetch({ latencyMs: 0, eventDelayMs: 1, live: false }), mock: true });

describe("vendor reputation", () => {
  it("the mock serves the registry score, schema-checked", async () => {
    const vs = await client().vendors();
    const md = vs.find((v) => v.key === "marketdata")!;
    expect(md.reputation).toEqual({ score: 92, reviews: 1, updatedAt: expect.any(Number) });
    expect(reputationOf(md)).toBe(92);
  });

  it("reputationOf prefers Vendor.reputation, falls back to the reason text, else null", () => {
    const base = { key: "x", name: "X", agentId: "9", payTo: "0x0000000000000000000000000000000000000001", verified: true, resourceUrl: "u", price: "0.01", description: "d" };
    expect(reputationOf({ ...base, verifiedReason: "reputation 40 from 1", reputation: { score: 77, reviews: 2, updatedAt: 1 } })).toBe(77);
    expect(reputationOf({ ...base, verifiedReason: "Reputation 20 is below the minimum", reputation: null })).toBe(20);
    expect(reputationOf({ ...base, verifiedReason: null })).toBeNull();
    // older gateways omit the field; the contract still parses
    expect(Vendor.safeParse({ ...base, verifiedReason: null }).success).toBe(true);
    expect(Vendor.safeParse({ ...base, verifiedReason: null, reputation: { score: 101, reviews: 0, updatedAt: 0 } }).success).toBe(false);
  });
});

describe("revoke from the drawer", () => {
  it("the tree says who can revoke; revoking a treasury grant revokes its subtree and records the tx", async () => {
    const g = client();
    let nodes = (await g.tree()).nodes;
    const root = nodes.find((n) => n.revokeBy === "treasury")!;
    const child = nodes.find((n) => n.parentId === root.id)!;
    expect(child.revokeBy).toBeNull();
    await expect(g.revoke({ delegationHash: child.id as `0x${string}` })).rejects.toThrow(/Only the delegator/);
    const r = await g.revoke({ delegationHash: root.id as `0x${string}` });
    expect(r.status).toBe("sequenced");
    nodes = (await g.tree()).nodes;
    expect(nodes.find((n) => n.id === root.id)).toMatchObject({ status: "revoked", revokedTx: r.tx });
    expect(nodes.find((n) => n.id === child.id)).toMatchObject({ status: "revoked", statusReason: expect.stringMatching(/parent link/) });
    await expect(g.revoke({ delegationHash: root.id as `0x${string}` })).rejects.toThrow(/already revoked/);
  });

  it("the typed confirmation ignores case, spacing and the ellipsis of short addresses", () => {
    expect(confirmMatches("growth", "Growth")).toBe(true);
    expect(confirmMatches("  Sandbox   visitor 0x1234...abcd ", "Sandbox visitor 0x1234…abcd")).toBe(true);
    expect(confirmMatches("Grow", "Growth")).toBe(false);
    expect(confirmMatches("", "")).toBe(false);
  });
});

describe("setup wizard: first budget (lib/firstBudget on the mock gateway)", () => {
  const mem = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  const owner = privateKeyToAccount(keccak256(toHex("console-test:owner")));
  const policy = { delegateLabel: "Research", cap: "1500000", period: { amount: "50000", seconds: 86_400 }, expiresInSeconds: 2_592_000, maxPerPayment: null, payees: "erc8004-verified" as const, minReputation: 70 };

  it("key → draft → the owner signs the Kernel typed data → registered; resumable; then funded and a first payment", async () => {
    const g = client();
    const plan = await g.setupKernel({ owner: owner.address });
    const kernel = plan.kernel as Address;
    await expect(g.setupGrantDraft({ kernel, delegate: owner.address, policy })).rejects.toThrow(/isn't a treasury created by this setup wizard/);
    await g.setupKernelSubmit({ userOp: plan.userOp, signature: `0x${"11".repeat(65)}` });
    const storage = mem();
    const stages: string[] = [];
    let signed: unknown;
    const out = await signFirstBudget({
      gateway: g,
      kernel,
      owner: owner.address,
      policy,
      storage,
      signTypedData: async (_o, td) => {
        expect(td.domain).toMatchObject({ name: "Kernel", version: "0.3.1", verifyingContract: kernel });
        signed = td;
        return owner.signTypedData({ ...td, domain: { ...td.domain, verifyingContract: td.domain.verifyingContract as Address }, message: { hash: td.message.hash as `0x${string}` } });
      },
      onStage: (s) => stages.push(s),
    });
    expect(signed).toBeDefined();
    expect(stages).toEqual(["creating-key", "drafting", "signing", "registering"]);
    expect(String(out.delegation!.signature)).toMatch(/^0x00[0-9a-f]{130}$/);
    expect(loadFirstBudget(kernel, storage)).toMatchObject({ agent: out.agent, delegationHash: out.delegationHash });
    // asking again resumes: no second draft, no second signature
    const again = await signFirstBudget({ gateway: g, kernel, owner: owner.address, policy, storage, signTypedData: async () => { throw new Error("must not sign twice"); } });
    expect(again.delegationHash).toBe(out.delegationHash);
    const node = (await g.tree()).nodes.find((n) => n.id === out.delegationHash);
    expect(node).toMatchObject({ treasury: kernel, kind: "root", delegateLabel: "Research (your agent)" });
    // the funding step polls until tUSD8 arrives
    let t = await g.setupTreasury(kernel);
    expect(t.balance).toBe("0");
    for (let i = 0; i < 3; i++) t = await g.setupTreasury(kernel);
    expect(BigInt(t.balance)).toBeGreaterThan(0n);
    expect(t.grants).toContain(out.delegationHash);
    // first payment (simulated rail in mock mode)
    const org = await g.org();
    const v = (await g.vendors()).find((x) => x.verified)!;
    const paid = await payFirst({ org, saved: out, vendor: v, mock: true });
    expect(paid.ok).toBe(true);
  });
});
