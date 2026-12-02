import { describe, expect, it } from "vitest";
import { createGatewayApp, type AppDeps } from "../src/app";

const TOKEN = "admin-token-0123456789abcdefghij";
function app(publicShowcase?: { perDay: number; perIpPerDay: number }) {
  let started = 0;
  let busy = false;
  const runs = {
    assertCanStart: () => {
      if (busy) throw Object.assign(new Error("busy"), { status: 409 });
    },
    start: () => ({ id: `run-showcase-${++started}` }),
    get: () => undefined,
  };
  const d = { chainId: 440050, live: false, adminTokens: [TOKEN], corsOrigins: ["*"], trustProxy: true, trustedHops: 1, policyPerIpPerHour: 5, publicShowcase, runs } as unknown as AppDeps;
  const a = createGatewayApp(d);
  const post = (ip: string, admin = false) =>
    a.request("/api/showcase/run", { method: "POST", headers: { "x-forwarded-for": ip, ...(admin ? { authorization: `Bearer ${TOKEN}` } : {}) } });
  return { post, started: () => started, setBusy: (b: boolean) => (busy = b) };
}

describe("public showcase runs", () => {
  it("are off by default: no token → 401", async () => {
    const a = app();
    expect((await a.post("1.1.1.1")).status).toBe(401);
    expect((await a.post("1.1.1.1", true)).status).toBe(202);
  });

  it("when on: capped per IP and per day; the admin token bypasses the caps", async () => {
    const a = app({ perDay: 3, perIpPerDay: 2 });
    expect((await a.post("1.1.1.1")).status).toBe(202);
    expect((await a.post("1.1.1.1")).status).toBe(202);
    const r = await a.post("1.1.1.1");
    expect(r.status).toBe(429);
    expect(((await r.json()) as { error: string }).error).toMatch(/from this network already/);
    expect((await a.post("2.2.2.2")).status).toBe(202);
    const day = await a.post("3.3.3.3");
    expect(day.status).toBe(429);
    expect(((await day.json()) as { error: string }).error).toMatch(/public live runs are used up/);
    expect((await a.post("3.3.3.3", true)).status).toBe(202);
    expect(a.started()).toBe(4);
  });
});
