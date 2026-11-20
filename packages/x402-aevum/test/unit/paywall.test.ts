import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { HEADER_PAYMENT_REQUIRED, decodePaymentRequired, paywall, type SupportedResponse } from "../../src";

const DM = "0xD2cB139905fbe06fc8770905D8ba3d77D9e98008";
const RELAYER = "0x1dD58Fb4531b58DC4C84b7bEB2F4F693eEBF5ACD";
const PAY_TO = "0xfD0f2b2D6F0396Ac8D2551bCA376C211f19d4c29";

const supported: SupportedResponse = {
  kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:44005", extra: { assetTransferMethods: ["eip3009", "erc7710"], delegationManagers: [DM], delegate: RELAYER } }],
  extensions: [],
  signers: {},
};
const fakeFacilitator = async (url: string) => {
  if (url.endsWith("/supported")) return Response.json(supported);
  return new Response("unexpected", { status: 500 });
};

function app(extra?: Record<string, string | number | boolean>) {
  const a = new Hono();
  a.use("/report", paywall({ price: "0.01", payTo: PAY_TO, facilitatorUrl: "http://facilitator.test", fetch: fakeFacilitator, extra }));
  a.get("/report", (c) => c.json({ ok: true }));
  return a;
}

describe("paywall seller hints", () => {
  it("adds hints to every accepted requirement", async () => {
    const res = await app({ erc8004AgentId: "1" }).request("/report");
    expect(res.status).toBe(402);
    const pr = decodePaymentRequired(res.headers.get(HEADER_PAYMENT_REQUIRED)!);
    expect(pr.accepts.length).toBe(2);
    for (const r of pr.accepts) expect(r.extra?.erc8004AgentId).toBe("1");
    expect(pr.accepts.map((r) => r.amount)).toEqual(["10000", "10000"]);
  });

  it("can't override protocol fields or inject a transfer method", async () => {
    const res = await app({ assetTransferMethod: "erc7710", delegate: "0x000000000000000000000000000000000000dEaD", name: "evil", version: "9" }).request("/report");
    const pr = decodePaymentRequired(res.headers.get(HEADER_PAYMENT_REQUIRED)!);
    const [eip3009, erc7710] = pr.accepts;
    expect(eip3009!.extra).toEqual({ name: "tUSD8", version: "2" });
    expect(erc7710!.extra).toMatchObject({ name: "tUSD8", version: "2", assetTransferMethod: "erc7710", delegate: RELAYER, delegationManager: DM });
  });
});
