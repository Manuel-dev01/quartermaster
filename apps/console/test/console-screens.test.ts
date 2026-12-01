/** Console screens: the additive gateway routes (stats, lineage, kill undo, reject reason) through the validating client, and the tree helpers. */
import { describe, expect, it } from "vitest";
import { createGatewayClient } from "../src/lib/api";
import { mockFetch } from "../src/mocks/gateway";
import { tiersOf, topFrozen } from "../src/components/qm/console";

const client = () => createGatewayClient({ baseUrl: "http://mock.gateway", fetch: mockFetch({ latencyMs: 0, eventDelayMs: 1, live: false }), mock: true });

describe("console screen routes (mock gateway, schema-checked)", () => {
  it("stats: today in the viewer's zone, the week, by agent, pending approvals", async () => {
    const g = client();
    const s = await g.stats({ tzOffset: new Date().getTimezoneOffset() });
    expect(BigInt(s.week.spent)).toBeGreaterThanOrEqual(BigInt(s.today.spent));
    expect(s.pendingApprovals).toBe((await g.approvals()).filter((a) => a.status === "pending").length);
    expect(Date.parse(s.todaySince)).toBeLessThanOrEqual(Date.now());
  });

  it("receipts carry purpose words; lineage names each hop with a signature", async () => {
    const g = client();
    const items = (await g.receipts({ limit: 50 })).items;
    const withChain = items.find((r) => r.authorityChain.length >= 3)!;
    expect(items.some((r) => r.purposeText)).toBe(true);
    const l = await g.lineage(withChain.id);
    expect(l.hops).toHaveLength(withChain.authorityChain.length);
    expect(l.hops.at(-1)).toMatchObject({ known: true, kind: "root" });
    expect(l.hops.every((h) => !h.known || h.signature)).toBe(true);
    await expect(g.lineage("nope")).rejects.toThrow(/no receipt/);
  });

  it("kill → breaker info on the tree → undo, for a branch, an agent and the realm", async () => {
    const g = client();
    let nodes = (await g.tree()).nodes;
    const root = nodes.find((n) => n.kind === "root")!;
    await g.kill({ action: "tripDelegation", delegationHash: root.id as `0x${string}`, reason: "t" });
    nodes = (await g.tree()).nodes;
    expect(nodes.find((n) => n.id === root.id)).toMatchObject({ status: "frozen", breaker: { code: 2, link: root.id } });
    expect(topFrozen(nodes)?.id).toBe(root.id);
    const r = await g.resetKill({ action: "resetDelegation", delegationHash: root.id as `0x${string}` });
    expect(r.status).toBe("sequenced");
    nodes = (await g.tree()).nodes;
    expect(nodes.find((n) => n.id === root.id)).toMatchObject({ status: "active", breaker: null });
    expect(topFrozen(nodes)).toBeNull();

    const agent = nodes.find((n) => n.kind === "grant" && n.status === "active")!;
    await g.kill({ action: "quarantineAgent", agent: agent.delegate as `0x${string}`, reason: "t" });
    expect((await g.tree()).nodes.find((n) => n.id === agent.id)).toMatchObject({ status: "quarantined", breaker: { code: 4 } });
    await g.resetKill({ action: "releaseAgent", agent: agent.delegate as `0x${string}` });
    expect((await g.tree()).nodes.find((n) => n.id === agent.id)?.status).toBe("active");

    await g.kill({ action: "tripRealm", reason: "t" });
    expect((await g.tree()).nodes.some((n) => n.breaker?.code === 1)).toBe(true);
    await g.resetKill({ action: "resetRealm" });
    expect((await g.tree()).nodes.some((n) => n.breaker?.code === 1)).toBe(false);
    expect((await g.alerts())[0]!.reason).toMatch(/unfrozen/);
  });

  it("reject sends an optional reason", async () => {
    const g = client();
    const pending = (await g.approvals()).find((a) => a.status === "pending")!;
    expect((await g.reject(pending.id, "  use the cached report  ")).status).toBe("rejected");
  });
});

describe("tree helpers", () => {
  const node = (id: string, parentId: string | null, status = "active") => ({ id, parentId, status }) as never;
  it("tiersOf groups by depth; topFrozen finds the highest frozen node", () => {
    const nodes = [node("a", null), node("b", "a", "frozen"), node("c", "b", "frozen"), node("d", "a"), node("x", "missing")];
    expect(tiersOf(nodes).map((t) => t.map((n: { id: string }) => n.id))).toEqual([["a", "x"], ["b", "d"], ["c"]]);
    expect((topFrozen(nodes) as { id: string } | null)?.id).toBe("b");
  });
});
