import { describe, expect, it } from "vitest";
import { receiptId } from "../src/eip712.ts";
import { verifySignature } from "../src/hmac.ts";
import { receiptView } from "../src/service.ts";
import { dispatchDue, retryDelayMs } from "../src/webhooks.ts";
import { H, payment, setup } from "./helpers.ts";

const BLOCK_MS = 1795121495 * 1000;

describe("receipt lifecycle", () => {
  it("issues a signed 'sequenced' receipt per indexed payment, once", async () => {
    const { store, source, svc } = setup();
    source.items = [payment(), payment({ id: 2, txHash: H("fd"), logIndex: 4, amount: "5000" }), payment({ id: 3, chainId: 1 })];
    expect(await svc.ingestOnce()).toBe(2); // the chain-1 item is ignored
    expect(await svc.ingestOnce()).toBe(0);
    expect(store.getMeta("indexer_after_id")).toBe("3");
    const id = receiptId(44005, payment().txHash as `0x${string}`, 4);
    const v = receiptView(store.getReceipt(id)!, 44005);
    expect(v).toMatchObject({ status: "sequenced", stage: "sequenced", amountFormatted: "0.01", payer: payment().realm, batchNumber: null });
    expect(v.eip712.message.finalityStage).toBe(3);
    expect(await svc.verify(id)).toMatchObject({ valid: true, recovered: svc.signer });
  });

  it("climbs sequenced → virtual → verified, re-signing and timing each stage", async () => {
    let now = BLOCK_MS + 2_000;
    const { store, source, zk, svc } = setup(() => now);
    source.items = [payment()];
    await svc.ingestOnce();
    const id = receiptId(44005, payment().txHash as `0x${string}`, 4);
    zk.batchOf.set(3606416n, 545530n);
    zk.hashOf.set(3606416n, payment().blockHash as `0x${string}`);
    zk.virtualBatch = 545500n;
    zk.verifiedBatch = 545200n;
    await svc.finalityOnce(); // learns the batch, still sequenced
    expect(store.getReceipt(id)).toMatchObject({ status: "sequenced", batch_number: 545530 });

    now = BLOCK_MS + 1_781_000;
    zk.virtualBatch = 545530n;
    const [u] = await svc.finalityOnce();
    expect(u).toMatchObject({ stage: "virtual", stageChanged: true });
    now = BLOCK_MS + 4_849_000;
    zk.verifiedBatch = 545626n;
    await svc.finalityOnce();
    const v = receiptView(store.getReceipt(id)!, 44005);
    expect(v.status).toBe("verified");
    expect(v.timings).toEqual({ toVirtualS: 1781, toVerifiedS: 4849 });
    expect(v.eip712.message.finalityStage).toBe(5);
    expect(v.eip712.message.batchNumber).toBe("545530");
    expect((await svc.verify(id))!.valid).toBe(true);
    expect(store.pendingFinality()).toHaveLength(0);
    // the tracker stops polling once everything is verified
    const calls = zk.calls;
    await svc.finalityOnce();
    expect(zk.calls).toBe(calls);
  });

  it("marks a receipt orphaned when its block was replaced", async () => {
    const { store, source, zk, svc } = setup();
    source.items = [payment()];
    await svc.ingestOnce();
    zk.batchOf.set(3606416n, 545530n);
    zk.hashOf.set(3606416n, H("ee"));
    await svc.finalityOnce();
    const v = receiptView(store.listReceipts({})[0]!, 44005);
    expect(v.status).toBe("orphaned");
    expect(v.statusText).toMatch(/reorganisation/);
  });

  it("carries signed/submitted from the facilitator and the x402 request hash onto the receipt", async () => {
    const { store, source, svc } = setup();
    await svc.reportStatus({ status: "signed", txHash: payment().txHash, resource: "https://marketdata.example/quote?sym=QDAY" });
    await svc.reportStatus({ status: "submitted", txHash: payment().txHash });
    source.items = [payment()];
    await svc.ingestOnce();
    const v = receiptView(store.listReceipts({})[0]!, 44005);
    expect(v.ladder.signed).toBeTypeOf("number");
    expect(v.ladder.submitted).toBeTypeOf("number");
    expect(v.ladder.sequenced).toBeTypeOf("number");
    expect(v.requestHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(v.eip712.message.requestHash).toBe(v.requestHash);
    expect((await svc.verify(v.id))!.valid).toBe(true);
  });

  it("a late status report updates and re-signs an existing receipt", async () => {
    const { store, source, svc } = setup();
    source.items = [payment()];
    await svc.ingestOnce();
    await svc.reportStatus({ status: "submitted", txHash: payment().txHash, requestHash: H("12") });
    const v = receiptView(store.listReceipts({})[0]!, 44005);
    expect(v.requestHash).toBe(H("12"));
    expect((await svc.verify(v.id))!.valid).toBe(true);
  });
});

describe("webhook delivery", () => {
  it("signs each delivery, retries failures with backoff and dead-letters after the limit", async () => {
    let now = 1_000_000;
    const { store, source, svc } = setup(() => now);
    const ok = store.addWebhook({ url: "https://ok.example/hook", secret: "whsec_ok", events: ["*"] });
    const bad = store.addWebhook({ url: "https://down.example/hook", secret: "whsec_bad", events: ["receipt.created"] });
    store.addWebhook({ url: "https://other.example/hook", secret: "x", events: ["receipt.orphaned"] });
    source.items = [payment()];
    await svc.ingestOnce();
    expect(store.deliveries()).toHaveLength(2); // the orphaned-only subscriber gets nothing

    const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      return new Response("", { status: url.includes("down") ? 503 : 200 });
    }) as unknown as typeof globalThis.fetch;

    const r1 = await dispatchDue(store, { fetch, now: () => now, maxAttempts: 3, rand: () => 0 });
    expect(r1).toEqual({ delivered: 1, retried: 1, dead: 0 });
    const okHit = seen.find((s) => s.url.includes("ok"))!;
    expect(verifySignature("whsec_ok", okHit.headers["x-qday-signature"], okHit.body, { nowS: Math.floor(now / 1000) }).ok).toBe(true);
    expect(okHit.headers["x-qday-event"]).toBe("receipt.created");
    expect(okHit.headers["x-qday-delivery-id"]).toMatch(/^dlv_/);
    expect(JSON.parse(okHit.body).receipt.status).toBe("sequenced");

    // not due yet, then due after the backoff
    expect(await dispatchDue(store, { fetch, now: () => now, maxAttempts: 3 })).toEqual({ delivered: 0, retried: 0, dead: 0 });
    now += 60_000;
    expect((await dispatchDue(store, { fetch, now: () => now, maxAttempts: 3, rand: () => 0 })).retried).toBe(1);
    now += 60_000;
    expect((await dispatchDue(store, { fetch, now: () => now, maxAttempts: 3 })).dead).toBe(1);
    const dl = store.deadLetters();
    expect(dl).toHaveLength(1);
    expect(dl[0]).toMatchObject({ webhook_id: bad.id, attempts: 3, last_status: 503 });
    expect(String(dl[0]!.last_error)).toBe("the endpoint answered HTTP 503; gave up after 3 attempts");
    // retries reuse the same delivery id
    const badIds = new Set(seen.filter((s) => s.url.includes("down")).map((s) => s.headers["x-qday-delivery-id"]));
    expect(badIds.size).toBe(1);
    expect(ok.id).toMatch(/^wh_/);
  });

  it("queues one delivery per subscriber per event key (idempotent)", () => {
    const { store } = setup();
    store.addWebhook({ url: "https://ok.example/hook", secret: "s", events: ["*"] });
    expect(store.enqueue("receipt.stage_changed", "receipt:0x1:verified", {})).toBe(1);
    expect(store.enqueue("receipt.stage_changed", "receipt:0x1:verified", {})).toBe(0);
  });

  it("backoff delay doubles and caps", () => {
    expect(retryDelayMs(0, 2000, 600_000, () => 1)).toBe(2000);
    expect(retryDelayMs(1, 2000, 600_000, () => 1)).toBe(4000);
    expect(retryDelayMs(20, 2000, 600_000, () => 1)).toBe(600_000);
  });
});
