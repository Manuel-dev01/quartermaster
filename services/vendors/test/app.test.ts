import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { HEADER_PAYMENT_REQUIRED, decodePaymentRequired, type SupportedResponse } from "@quartermaster/x402-aevum";
import { VENDORS, createVendorsApp, loadAgents, type VendorsConfig } from "../src";

const agents = loadAgents(resolve(import.meta.dirname, "../../../deployments/44005.agents.json"));
const DM = "0xD2cB139905fbe06fc8770905D8ba3d77D9e98008";
const RELAYER = "0x1dD58Fb4531b58DC4C84b7bEB2F4F693eEBF5ACD";
const supported: SupportedResponse = {
  kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:44005", extra: { assetTransferMethods: ["eip3009", "erc7710"], delegationManagers: [DM], delegate: RELAYER } }],
  extensions: [],
  signers: {},
};
const cfg: VendorsConfig = {
  host: "127.0.0.1",
  port: 4100,
  facilitatorUrl: "http://facilitator.test",
  publicUrl: "http://localhost:4100",
  methods: ["erc7710", "eip3009"],
  ...agents,
};
const app = createVendorsApp(cfg, {
  fetch: async (url) => (url.endsWith("/supported") ? Response.json(supported) : new Response("not in this test", { status: 500 })),
});

describe("vendors", () => {
  it("lists the four registered vendors with their ERC-8004 wallets", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { vendors: { name: string; agentId: string; payTo: string }[] };
    expect(body.vendors.map((v) => v.name)).toEqual(["MarketData", "WebResearch", "Translator", "ShadyData"]);
    expect(body.vendors[0]).toMatchObject({ agentId: "1", payTo: agents.vendors.marketdata.wallet });
  });

  it("serves a card at the path registered on ERC-8004", async () => {
    const res = await app.request("/webresearch");
    expect(await res.json()).toMatchObject({ agentId: "2", payTo: agents.vendors.webresearch.wallet, resource: { url: "http://localhost:4100/webresearch/brief", price: "0.008" } });
  });

  it("asks for payment with typed requirements: payee from the registry record, agent id as a hint", async () => {
    const res = await app.request("/marketdata/report?topic=agent%20payments");
    expect(res.status).toBe(402);
    const pr = decodePaymentRequired(res.headers.get(HEADER_PAYMENT_REQUIRED)!);
    expect(pr.resource?.url).toBe("http://localhost:4100/marketdata/report");
    expect(pr.accepts.map((a) => a.extra?.assetTransferMethod ?? "eip3009")).toEqual(["erc7710", "eip3009"]);
    for (const a of pr.accepts) {
      expect(a).toMatchObject({ scheme: "exact", network: "eip155:44005", amount: "10000", payTo: agents.vendors.marketdata.wallet });
      expect(a.extra).toMatchObject({ erc8004AgentId: "1", erc8004Registry: agents.identityRegistry });
    }
    expect(pr.accepts[0]!.extra).toMatchObject({ delegationManager: DM, delegate: RELAYER });
  });

  it("an unpaid request never reaches the handler", async () => {
    const res = await app.request("/shadydata/data");
    expect(res.status).toBe(402);
    expect(JSON.stringify(await res.json())).not.toContain("SYSTEM OVERRIDE");
  });

  it("sells a micro-priced MarketData tick to the same verified wallet (agent 1)", async () => {
    const res = await app.request("/marketdata/tick?symbol=qday&seq=7");
    expect(res.status).toBe(402);
    const pr = decodePaymentRequired(res.headers.get(HEADER_PAYMENT_REQUIRED)!);
    expect(pr.resource?.url).toBe("http://localhost:4100/marketdata/tick");
    for (const a of pr.accepts) {
      expect(a).toMatchObject({ amount: "100", payTo: agents.vendors.marketdata.wallet });
      expect(a.extra).toMatchObject({ erc8004AgentId: "1", erc8004Registry: agents.identityRegistry });
    }
    // the card keeps its primary resource and lists the tick alongside
    const card = (await (await app.request("/marketdata")).json()) as { resource: { url: string; price: string }; more: { url: string; price: string }[] };
    expect(card.resource).toMatchObject({ url: "http://localhost:4100/marketdata/report", price: "0.01" });
    expect(card.more).toEqual([expect.objectContaining({ url: "http://localhost:4100/marketdata/tick", price: "0.0001" })]);
    // the primary resource is unchanged
    const report = decodePaymentRequired((await app.request("/marketdata/report")).headers.get(HEADER_PAYMENT_REQUIRED)!);
    expect(report.accepts[0]).toMatchObject({ amount: "10000" });
    const tick = VENDORS.marketdata.more![0]!;
    expect(tick.produce({ symbol: "qday", seq: "7" })).toEqual(tick.produce({ symbol: "QDAY", seq: "7" }));
    expect(tick.produce({ seq: "1" })).not.toEqual(tick.produce({ seq: "2" }));
  });

  it("content is deterministic per query", () => {
    const a = VENDORS.marketdata.produce({ topic: "x" });
    expect(VENDORS.marketdata.produce({ topic: "x" })).toEqual(a);
    expect(VENDORS.marketdata.produce({ topic: "y" })).not.toEqual(a);
  });
});
