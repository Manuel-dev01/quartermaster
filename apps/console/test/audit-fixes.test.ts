/** Regressions for the 2026-12-02 audit: sandbox lifecycle edge cases, payee labels, receipts filters. */
import { describe, expect, it } from "vitest";
import { createGatewayClient, GatewayError, type GatewayClient } from "../src/lib/api";
import { mockFetch } from "../src/mocks/gateway";
import { SandboxController } from "../src/lib/sandbox";
import { payeeName } from "../src/components/qm/util";

const client = () => createGatewayClient({ baseUrl: "http://mock.gateway", fetch: mockFetch({ latencyMs: 0, eventDelayMs: 1 }), mock: true });
const memStorage = () => {
  const mem = new Map<string, string>();
  return { mem, storage: { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) } };
};

describe("payee labels", () => {
  it("strips the gateway's ERC-8004 id suffix as well as the older forms", () => {
    expect(payeeName("MarketData (ERC-8004 #1)")).toBe("MarketData");
    expect(payeeName("MarketData (agent 1)")).toBe("MarketData");
    expect(payeeName("Acme (external)")).toBe("Acme");
    expect(payeeName("0x2D22…attacker")).toBe("0x2D22…attacker");
  });
});

describe("receipts filters", () => {
  it("filters by delegation hash and by tx hash", async () => {
    const g = client();
    const all = (await g.receipts({ limit: 50 })).items;
    const withChain = all.find((r) => r.authorityChain.length > 0)!;
    const del = withChain.authorityChain.at(-1)!;
    const byDel = await g.receipts({ delegation: del, limit: 50 });
    expect(byDel.items.length).toBeGreaterThan(0);
    expect(byDel.items.every((r) => r.authorityChain.some((h) => h.toLowerCase() === del.toLowerCase()))).toBe(true);
    const tx = all.find((r) => r.tx)!.tx!;
    const byTx = await g.receipts({ tx: [tx], limit: 50 });
    expect(byTx.items.map((r) => r.tx)).toEqual([tx]);
  });
});

describe("sandbox lifecycle", () => {
  it("Start over while the budget is loading stops quietly (no raw error)", async () => {
    const { storage } = memStorage();
    const c = new SandboxController({ gateway: client(), storage, pollMs: 5, finalityTimeoutMs: 50 });
    const started = c.start();
    c.reset(); // pressed while the session request is in flight
    await started;
    expect(c.getState().phase).toBe("idle");
    expect(c.getState().error).toBeNull();
    c.dispose();
  });

  it("a transient failure while resuming keeps the stored key", async () => {
    const { mem, storage } = memStorage();
    const a = new SandboxController({ gateway: client(), storage, pollMs: 5, finalityTimeoutMs: 50 });
    await a.start();
    expect(mem.size).toBe(1);
    a.dispose();
    const flaky: GatewayClient = { ...client(), getSandboxSession: async () => { throw new GatewayError("The gateway had a problem. Try again in a moment.", { status: 503, route: "/api/sandbox/session" }); } };
    const b = new SandboxController({ gateway: flaky, storage, pollMs: 5, finalityTimeoutMs: 50 });
    expect(await b.restore()).toBe(false);
    expect(b.getState().phase).toBe("error");
    expect(b.getState().error).toMatch(/session is kept/);
    expect(mem.size).toBe(1); // still there: a reload resumes the same session
    const gone: GatewayClient = { ...client(), getSandboxSession: async () => { throw new GatewayError("Not found.", { status: 404, route: "/api/sandbox/session" }); } };
    const c = new SandboxController({ gateway: gone, storage, pollMs: 5, finalityTimeoutMs: 50 });
    expect(await c.restore()).toBe(false);
    expect(mem.size).toBe(0); // the gateway no longer knows it: forget it
    b.dispose();
    c.dispose();
  });

  it("counts down from what the gateway said was left, and an expiry during a payment sticks", async () => {
    const { storage } = memStorage();
    const g = client();
    const resumed: GatewayClient = { ...g, createSandboxSession: async (req) => ({ ...(await g.createSandboxSession(req)), remaining: "30000" }) };
    const c = new SandboxController({ gateway: resumed, storage, pollMs: 5, finalityTimeoutMs: 50 });
    await c.start();
    expect(c.getState().remaining).toBe("30000");
    expect(c.getState().spent).toBe("20000"); // cap 0.05 − 0.03 left
    const v = c.getState().vendors.find((x) => x.verified)!;
    const price = BigInt(Math.round(Number(v.price) * 1e6));
    const paying = c.pay(v.key);
    (c as unknown as { set: (p: object) => void }).set({ phase: "expired", error: "Your sandbox session has expired. Start a new one." });
    await paying;
    expect(c.getState().phase).toBe("expired"); // not re-opened to "paid"
    expect(c.getState().remaining).toBe((30000n - price).toString());
    c.dispose();
  });
});
