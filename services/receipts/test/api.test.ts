import { describe, expect, it } from "vitest";
import { createApp } from "../src/api.ts";
import { H, payment, setup } from "./helpers.ts";

const TOKEN = "t".repeat(32);

async function app(devMode = false) {
  const s = setup();
  s.source.items = [payment(), payment({ id: 2, txHash: H("fd"), amount: "5000", purpose: null })];
  await s.svc.ingestOnce();
  return { ...s, app: createApp(s.svc, { adminToken: TOKEN, devMode }) };
}

const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

describe("receipts API", () => {
  it("lists, fetches and verifies receipts", async () => {
    const { app: a } = await app();
    const list = (await (await a.request("/receipts")).json()) as any;
    expect(list.items).toHaveLength(2);
    const id = list.items[0].id;
    const one = (await (await a.request(`/receipts/${id}`)).json()) as any;
    expect(one).toMatchObject({ id, status: "sequenced", eip712: { primaryType: "Receipt", domain: { name: "Quartermaster Receipts", chainId: 44005 } } });
    const v = (await (await a.request(`/receipts/${id}/verify`)).json()) as any;
    expect(v).toMatchObject({ valid: true, reason: null });
    expect((await a.request(`/receipts/0xdead`)).status).toBe(404);
    expect((await a.request("/receipts?status=nope")).status).toBe(400);
    const filtered = (await (await a.request(`/receipts?txHash=${H("fd")}`)).json()) as any;
    expect(filtered.items.map((x: any) => x.amount)).toEqual(["5000"]);
  });

  it("exports CSV and JSON", async () => {
    const { app: a } = await app();
    const csv = await a.request("/export.csv");
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
    const text = await csv.text();
    const lines = text.trimEnd().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^receipt_id,status,block_time_utc,tx_hash/);
    expect(lines[1]).toContain(",0.01,");
    const json = (await (await a.request("/export.json")).json()) as any;
    expect(json.receipts).toHaveLength(2);
    expect(json.signer).toMatch(/^0x/);
  });

  it("guards admin routes and validates webhook URLs", async () => {
    const { app: a, store } = await app();
    const body = JSON.stringify({ url: "https://hooks.example/q" });
    expect((await a.request("/webhooks", { method: "POST", body, headers: { "content-type": "application/json" } })).status).toBe(401);
    expect((await a.request("/webhooks", { method: "POST", body, headers: { ...auth, authorization: "Bearer wrong" } })).status).toBe(401);
    const created = await a.request("/webhooks", { method: "POST", body, headers: auth });
    expect(created.status).toBe(201);
    const w = (await created.json()) as any;
    expect(w.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(w.events).toEqual(["*"]);
    const listed = (await (await a.request("/webhooks", { headers: auth })).json()) as any;
    expect(JSON.stringify(listed)).not.toContain(w.secret); // never shown again
    const http = await a.request("/webhooks", { method: "POST", body: JSON.stringify({ url: "http://hooks.example/q" }), headers: auth });
    expect(http.status).toBe(400);
    expect(((await http.json()) as any).error).toMatch(/https/);
    expect((await a.request("/webhooks", { method: "POST", body: JSON.stringify({ url: "http://127.0.0.1:9999/q" }), headers: auth })).status).toBe(201);
    expect((await a.request("/webhooks", { method: "POST", body: JSON.stringify({ url: "https://x.example", events: ["bogus"] }), headers: auth })).status).toBe(400);
    expect((await a.request(`/webhooks/${w.id}`, { method: "DELETE", headers: auth })).status).toBe(200);
    expect(store.listWebhooks().filter((x) => x.active)).toHaveLength(1);
  });

  it("accepts facilitator status reports with plain-language validation", async () => {
    const { app: a } = await app();
    const bad = await a.request("/status", { method: "POST", body: JSON.stringify({ status: "signed" }), headers: auth });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toMatch(/give a txHash or an EIP-3009 nonce/);
    const ok = await a.request("/status", { method: "POST", body: JSON.stringify({ status: "submitted", nonce: H("ab") }), headers: auth });
    expect(ok.status).toBe(202);
    expect(((await ok.json()) as any).statusText).toMatch(/waiting to be included/);
  });

  it("admin routes are off without a token unless on a local chain", async () => {
    const s = setup();
    const off = createApp(s.svc, { devMode: false });
    expect((await off.request("/webhooks", { method: "POST", body: "{}" })).status).toBe(503);
    const dev = createApp(s.svc, { devMode: true });
    expect((await dev.request("/webhooks", { method: "POST", body: JSON.stringify({ url: "http://hooks.example/q" }), headers: { "content-type": "application/json" } })).status).toBe(201);
  });

  it("/health reports the signer and plain-language stage descriptions", async () => {
    const { app: a, svc } = await app();
    await svc.finalityOnce();
    const r = await a.request("/health");
    const h = (await r.json()) as any;
    expect(r.status).toBe(200);
    expect(h.signer).toBe(svc.signer);
    expect(h.receipts).toEqual({ sequenced: 2 });
    expect(h.stages.verified).toMatch(/final/);
    expect(h.typicalSecondsAfterBlock).toMatchObject({ virtual: 1800, verified: 4800 });
  });
});
