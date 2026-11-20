import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ROOT_AUTHORITY, caveats, delegationHash, encodePermissionContext, parseDeployment, type Delegation } from "@quartermaster/x402-aevum";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { AlertStore, DenialWindow, Watchtower, createWatchtowerApp, normalise, pollIndexerOnce, type Alert, type Guardian, type GuardianResult, type Subject } from "../src";

const here = fileURLToPath(new URL(".", import.meta.url));
const dep = parseDeployment(JSON.parse(readFileSync(resolve(here, "../../../deployments/44005.json"), "utf8")));
const REALM: Address = "0x00000000000000000000000000000000000c0ffe";
const OTHER: Address = "0x00000000000000000000000000000000000beef0";
const agentA = privateKeyToAccount(keccak256(toHex("quartermaster-test:wt:a"))).address;
const agentB = privateKeyToAccount(keccak256(toHex("quartermaster-test:wt:b"))).address;
const TOKEN = "watchtower-test-token-0123456789";
const SIGNER_ONLY = "watchtower-signer-only-token-0123456789";

const ev = (agent: Address, o: Record<string, unknown> = {}) => ({ agent, realm: REALM, reason: "over the per-payment limit", source: "signer", ...o });

function stubGuardian(result: (s: Subject) => GuardianResult = () => ({ status: "sequenced", action: "quarantineAgent", txHash: `0x${"ab".repeat(32)}`, blockNumber: 7n, gasUsed: 50_000n })) {
  const calls: { s: Subject; reason: string }[] = [];
  const g = {
    address: "0xb1489730875fB2B2830187cB2e679561885580F1" as Address,
    async stop(s: Subject, reason: string, onStage?: (stage: "signed" | "submitted", h: Hex) => void) {
      calls.push({ s, reason });
      onStage?.("signed", `0x${"ab".repeat(32)}`);
      onStage?.("submitted", `0x${"ab".repeat(32)}`);
      return result(s);
    },
    async isGuardian() {
      return true;
    },
  };
  return { g: g as unknown as Guardian, calls };
}

describe("windowing", () => {
  it("trips at N within the window, once, per subject", () => {
    let t = 0;
    const w = new DenialWindow({ threshold: 3, windowMs: 60_000 }, () => t);
    const a: Subject = { type: "agent", realm: REALM, agent: agentA };
    const b: Subject = { type: "agent", realm: REALM, agent: agentB };
    expect(w.record(a)).toBeUndefined();
    t = 10_000;
    expect(w.record(a)).toBeUndefined();
    expect(w.record(b)).toBeUndefined();
    t = 20_000;
    const tr = w.record(a);
    expect(tr).toMatchObject({ count: 3, firstAt: 0, lastAt: 20_000 });
    t = 21_000;
    expect(w.record(a)).toBeUndefined(); // already tripped
    expect(w.count(b)).toBe(1);
  });

  it("old denials fall out of the window", () => {
    let t = 0;
    const w = new DenialWindow({ threshold: 3, windowMs: 60_000 }, () => t);
    const a: Subject = { type: "agent", realm: REALM, agent: agentA };
    w.record(a);
    t = 30_000;
    w.record(a);
    t = 61_000; // the first one expired
    expect(w.record(a)).toBeUndefined();
    expect(w.count(a)).toBe(2);
    t = 70_000;
    expect(w.record(a)).toMatchObject({ count: 3 });
  });

  it("realms are separate; reset and untrip re-arm", () => {
    let t = 0;
    const w = new DenialWindow({ threshold: 2, windowMs: 60_000 }, () => t);
    const a: Subject = { type: "agent", realm: REALM, agent: agentA };
    const a2: Subject = { type: "agent", realm: OTHER, agent: agentA };
    w.record(a);
    expect(w.record(a2)).toBeUndefined();
    expect(w.record(a)).toBeDefined();
    w.untrip(a);
    expect(w.record(a)).toBeDefined();
    w.reset(a);
    expect(w.count(a)).toBe(0);
    expect(w.record(a)).toBeUndefined();
  });
});

describe("normalisation", () => {
  it("decodes a facilitator failure's permission context into agent, leaf hash and realm", () => {
    const root: Delegation = {
      delegate: agentB,
      delegator: OTHER,
      authority: ROOT_AUTHORITY,
      caveats: [caveats.circuitBreaker(dep.CircuitBreakerEnforcer, REALM)],
      salt: 1n,
      signature: "0x00",
    };
    const leaf: Delegation = { delegate: agentB, delegator: agentA, authority: delegationHash(root), caveats: [], salt: 2n, signature: "0x00" };
    const n = normalise(
      { source: "facilitator", invalidReason: "invalid_exact_evm_payload_delegation", invalidMessage: "CircuitBreakerEnforcer:delegation-tripped", paymentPayload: { payload: { permissionContext: encodePermissionContext([leaf, root]) } } },
      { dep },
    );
    expect(n).toMatchObject({ ok: true, event: { agent: agentA, realm: REALM, delegationHash: delegationHash(leaf).toLowerCase(), kind: "denied", reason: "CircuitBreakerEnforcer:delegation-tripped" } });
  });

  it("transient facilitator failures are errors, not denials; bad events are rejected", () => {
    expect(normalise({ source: "facilitator", agent: agentA, errorReason: "unexpected_settle_error", errorMessage: "RPC timeout while waiting for the receipt" })).toMatchObject({ ok: true, event: { kind: "error" } });
    expect(normalise({ source: "signer", agent: agentA })).toMatchObject({ ok: false });
    expect(normalise({ source: "signer", reason: "x" })).toMatchObject({ ok: false, error: /neither an agent nor a delegation/ });
    expect(normalise({ source: "nobody", agent: agentA, reason: "x" })).toMatchObject({ ok: false });
  });
});

describe("watchtower service", () => {
  const setup = (o: { guardian?: Guardian; realms?: Address[]; webhook?: (body: string, h: Headers) => void } = {}) => {
    const store = new AlertStore();
    const w = new Watchtower({
      store,
      rule: { threshold: 3, windowMs: 60_000 },
      guardian: o.guardian,
      realms: o.realms,
      dep,
      webhook: o.webhook
        ? {
            url: "http://hooks.local/x",
            secret: "whsec_test",
            baseMs: 1,
            fetch: (async (_u: string, init: RequestInit) => {
              o.webhook!(String(init.body), new Headers(init.headers));
              return new Response(null, { status: 204 });
            }) as unknown as typeof fetch,
          }
        : undefined,
    });
    const app = createWatchtowerApp(w, {
      tokens: [
        { token: TOKEN, source: "*" },
        { token: SIGNER_ONLY, source: "signer" },
      ],
    });
    const post = (body: unknown, token = TOKEN) => app.request("/events", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const get = (p: string) => app.request(p, { headers: { authorization: `Bearer ${TOKEN}` } });
    return { w, app, post, get, store };
  };

  it("auth: tokens required; source-scoped tokens can't impersonate other sources", async () => {
    const { app, post } = setup();
    expect((await app.request("/health")).status).toBe(200);
    expect((await app.request("/alerts")).status).toBe(401);
    expect((await post(ev(agentA), "wrong-token-wrong-token-wrong")).status).toBe(401);
    expect((await post(ev(agentA, { source: "facilitator" }), SIGNER_ONLY)).status).toBe(403);
    expect((await post(ev(agentA), SIGNER_ONLY)).status).toBe(202);
    expect((await post({ nope: 1 })).status).toBe(400);
    // reads need the admin token; /health shows no agents, realms or addresses
    const scoped = { headers: { authorization: `Bearer ${SIGNER_ONLY}` } };
    expect((await app.request("/alerts", scoped)).status).toBe(403);
    expect((await app.request("/alerts/x", scoped)).status).toBe(403);
    expect((await app.request("/events", scoped)).status).toBe(403);
    expect((await app.request("/alerts", { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
    const health = JSON.stringify(await (await app.request("/health")).json());
    expect(health).not.toMatch(/0x[0-9a-fA-F]{40}/);
  });

  it("N denials → one quarantine, an alert with the tx hash, and signed webhooks", async () => {
    const hooks: { body: string; h: Headers }[] = [];
    const { g, calls } = stubGuardian();
    const { w, post, get } = setup({ guardian: g, webhook: (body, h) => hooks.push({ body, h }) });
    for (let i = 0; i < 2; i++) expect(await (await post(ev(agentA, { agentName: "research" }))).json()).toMatchObject({ counted: true, count: i + 1 });
    await post(ev(agentB));
    const third = (await (await post(ev(agentA, { reason: "rate limited" }))).json()) as { alert: { status: string; message: string } };
    expect(["pending", "signed", "submitted", "sequenced"]).toContain(third.alert.status);
    expect(third.alert.message).toMatch(/Agent "research" .* had 3 denied attempts in 60 s/);
    await post(ev(agentA)); // a 4th: no second transaction
    await w.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.s).toEqual({ type: "agent", realm: REALM, agent: agentA });
    expect(calls[0]!.reason).toMatch(/^watchtower: 3 denied attempts in 60s; last: rate limited/);
    const alerts = (await (await get("/alerts")).json()) as Alert[];
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ status: "sequenced", action: "quarantineAgent", agent: agentA, realm: REALM, txHash: `0x${"ab".repeat(32)}`, blockNumber: "7" });
    expect(alerts[0]!.trigger!.reasons).toContain("rate limited");
    expect(hooks.map((x) => x.h.get("x-qday-event"))).toEqual(["watchtower.alert", "watchtower.alert_updated"]);
    for (const { body, h } of hooks) {
      const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(h.get("x-qday-signature")!)!;
      expect(createHmac("sha256", "whsec_test").update(`${m[1]}.${body}`).digest("hex")).toBe(m[2]);
      expect(h.get("x-qday-delivery-id")).toMatch(/^dlv_/);
    }
    expect(((await (await get(`/alerts/${alerts[0]!.id}`)).json()) as Alert).id).toBe(alerts[0]!.id);
    expect(((await (await get(`/events?agent=${agentA}`)).json()) as unknown[]).length).toBe(4);
  });

  it("errors are recorded but never counted", async () => {
    const { g, calls } = stubGuardian();
    const { w, post } = setup({ guardian: g });
    for (let i = 0; i < 5; i++) expect(await (await post(ev(agentA, { kind: "error", reason: "RPC timeout" }))).json()).toMatchObject({ counted: false });
    await w.idle();
    expect(calls).toHaveLength(0);
  });

  it("events with only a delegation hash trip that delegation", async () => {
    const { g, calls } = stubGuardian(() => ({ status: "sequenced", action: "tripDelegation", txHash: `0x${"cd".repeat(32)}`, blockNumber: 9n, gasUsed: 1n }));
    const { w, post } = setup({ guardian: g });
    const h = keccak256(toHex("leaf"));
    for (let i = 0; i < 3; i++) await post({ delegationHash: h, realm: REALM, reason: "simulation reverted: payee-not-allowlisted", source: "facilitator" });
    await w.idle();
    expect(calls[0]!.s).toEqual({ type: "delegation", realm: REALM, delegationHash: h });
  });

  it("a failed transaction is reported and re-armed; foreign realms and alert-only mode send nothing", async () => {
    const { g, calls } = stubGuardian(() => ({ status: "failed", action: "quarantineAgent", error: "0xb148… isn't a guardian of treasury 0x…c0ffe, so it can't stop anything there." }));
    const s1 = setup({ guardian: g });
    for (let i = 0; i < 3; i++) await s1.post(ev(agentA));
    await s1.w.idle();
    expect(s1.store.alerts()[0]).toMatchObject({ status: "failed", error: /isn't a guardian/ });
    await s1.post(ev(agentA)); // re-armed: the next denial retries
    await s1.w.idle();
    expect(calls).toHaveLength(2);

    const s2 = setup({ guardian: stubGuardian().g, realms: [OTHER] });
    for (let i = 0; i < 3; i++) await s2.post(ev(agentA));
    expect(s2.store.alerts()[0]).toMatchObject({ status: "skipped", action: "none", error: /isn't one this watchtower guards/ });

    const s3 = setup();
    for (let i = 0; i < 3; i++) await s3.post(ev(agentA));
    expect(s3.store.alerts()[0]).toMatchObject({ status: "skipped", error: /alert-only mode/ });
  });

  it("indexer feed: someone else's quarantine is observed (no tx); a release re-arms", async () => {
    const { g, calls } = stubGuardian();
    const { w, post, store } = setup({ guardian: g });
    const items = [
      { txHash: `0x${"11".repeat(32)}`, logIndex: 0, blockNumber: 100, kind: "AgentQuarantined", realm: REALM, agent: agentA, by: "0xb1489730875fB2B2830187cB2e679561885580F1", reason: "manual" },
    ];
    const f = (async () => new Response(JSON.stringify({ items }))) as unknown as typeof fetch;
    expect(await pollIndexerOnce(w, "http://idx.local", f)).toBe(1);
    expect(await pollIndexerOnce(w, "http://idx.local", f)).toBe(0); // deduped at the cursor block
    expect(store.alerts()[0]).toMatchObject({ status: "observed", action: "quarantineAgent", agent: agentA });
    for (let i = 0; i < 3; i++) await post(ev(agentA));
    await w.idle();
    expect(calls).toHaveLength(0);
    items.push({ txHash: `0x${"22".repeat(32)}`, logIndex: 0, blockNumber: 101, kind: "AgentReleased", realm: REALM, agent: agentA, by: REALM, reason: "" });
    expect(await pollIndexerOnce(w, "http://idx.local", f)).toBe(1);
    for (let i = 0; i < 3; i++) await post(ev(agentA));
    await w.idle();
    expect(calls).toHaveLength(1);
  });
});
