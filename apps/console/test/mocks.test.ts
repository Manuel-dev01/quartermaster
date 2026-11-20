/** The mock gateway must satisfy @quartermaster/api on every route, through the same validating client the app uses. */
import { describe, expect, it } from "vitest";
import { createGatewayClient } from "../src/lib/api";
import { mockFetch } from "../src/mocks/gateway";
import { SandboxController } from "../src/lib/sandbox";
import { formatAtomic, formatTusd, parseTusd, relativeTime, shortAddress } from "../src/lib/format";

const client = () => createGatewayClient({ baseUrl: "http://mock.gateway", fetch: mockFetch({ latencyMs: 0, eventDelayMs: 1 }), mock: true });

describe("mock gateway satisfies the contract", () => {
  it("answers every read route with schema-valid data", async () => {
    const g = client();
    expect((await g.health()).ok).toBe(true);
    const org = await g.org();
    expect(org.contracts.VerifiedPayeeEnforcer).toMatch(/^0x/);
    const tree = await g.tree();
    expect(tree.nodes.length).toBeGreaterThan(3);
    const page = await g.receipts({ limit: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.cursor).toBe("2");
    expect((await g.receipts({ limit: 2, cursor: page.cursor })).items).toHaveLength(2);
    expect(await g.receiptsCsv()).toMatch(/^id,createdAt/);
    expect((await g.approvals()).some((a) => a.status === "pending")).toBe(true);
    expect((await g.alerts()).length).toBeGreaterThan(0);
    expect((await g.vendors()).find((v) => v.key === "shadydata")?.verified).toBe(false);
  });

  it("approves and rejects, and refuses a second decision", async () => {
    const g = client();
    const pending = (await g.approvals()).find((a) => a.status === "pending")!;
    const r = await g.approve(pending.id);
    expect(r.approval.status).toBe("approved");
    await expect(g.reject(pending.id)).rejects.toThrow(/already approved/);
  });

  it("kill switches freeze a branch, an agent and the realm", async () => {
    const g = client();
    const tree = await g.tree();
    const root = tree.nodes.find((n) => n.kind === "root")!;
    const k = await g.kill({ action: "tripDelegation", delegationHash: root.id as `0x${string}`, reason: "test" });
    expect(k.status).toBe("sequenced");
    const after = await g.tree();
    expect(after.nodes.filter((n) => n.parentId === root.id || n.id === root.id).every((n) => n.status !== "active")).toBe(true);
    await g.kill({ action: "tripRealm", reason: "test" });
    expect((await g.tree()).nodes.every((n) => n.status !== "active")).toBe(true);
  });

  it("policy preview, sandbox session, settlement and setup", async () => {
    const g = client();
    const p = await g.policyPreview({ text: "Give Growth $50 a week, reputation at least 80, no single payment over $2, until month end" });
    expect(p.policy.period).toEqual({ amount: "50000000", seconds: 604800 });
    expect(p.policy.maxPerPayment).toBe("2000000");
    expect(p.policy.minReputation).toBe(80);
    const address = "0x1111111111111111111111111111111111111111";
    const s = await g.createSandboxSession({ address });
    expect(s.cap).toBe("50000");
    expect((await g.getSandboxSession(address)).expiresAt).toBe(s.expiresAt);
    expect((await g.settlement("erc7710:0xabc")).finality).toBe("sequenced");
    const plan = await g.setupKernel({ owner: address });
    expect(plan.userOpHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect((await g.setupKernelSubmit({ userOp: plan.userOp, signature: "0x1234" })).status).toBe("sequenced");
  });

  it("streams a run over SSE until done", async () => {
    const g = client();
    const run = await g.runRedteam(["01-injection", "05-replay"]);
    const events: { seq: number; done: boolean }[] = [];
    await g.streamRun(run.eventsUrl, (e) => events.push(e));
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
    expect(events.at(-1)?.done).toBe(true);
  });
});

describe("sandbox state machine (simulated rail)", () => {
  it("walks start → ready → paid, and every break-it attempt is refused", async () => {
    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
    const c = new SandboxController({ gateway: client(), storage, pollMs: 5, finalityTimeoutMs: 50, pageStart: Date.now() });
    const phases: string[] = [];
    c.subscribe(() => phases.at(-1) !== c.getState().phase && phases.push(c.getState().phase));
    await c.start();
    expect(c.getState().phase).toBe("ready");
    expect(mem.size).toBe(1); // the key is in (session) storage, nowhere else
    expect((await c.attack("replay")).status).toBe("needs-payment");
    const run = await c.pay();
    expect(run?.status).toBe("settled");
    expect(run?.ladder.map((l) => l.stage)).toEqual(["signed", "submitted", "sequenced"]);
    expect(c.getState().timing.clickToSettledMs).toBeGreaterThan(0);
    expect(BigInt(c.getState().remaining!)).toBeLessThan(50000n);
    for (const k of ["unverified-payee", "over-cap", "replay"] as const) expect((await c.attack(k)).status).toBe("refused");
    expect(c.getState().attacks["over-cap"].reason).toMatch(/0.06 tUSD8 against a 0.05 tUSD8 cap/);
    expect(phases).toEqual(["creating-key", "requesting-session", "loading-vendors", "ready", "paying", "paid"]);
    c.reset();
    expect(mem.size).toBe(0);
    c.dispose();
  });
});

describe("format", () => {
  it("formats money without floats", () => {
    expect(formatAtomic("50000")).toBe("0.05");
    expect(formatAtomic("1021000")).toBe("1.021");
    expect(formatAtomic("123456789012")).toBe("123,456.789012");
    expect(formatTusd(null)).toBe("no cap");
    expect(parseTusd("$0.05")).toBe(50000n);
    expect(() => parseTusd("1.2345678")).toThrow();
    expect(shortAddress("0x50e77d69C43c874423367f6F32a8C69923259825")).toBe("0x50e7…9825");
    expect(relativeTime(Date.now() / 1000 + 29 * 60)).toBe("in 29 min");
  });
});
