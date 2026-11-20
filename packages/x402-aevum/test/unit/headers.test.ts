import { describe, expect, it } from "vitest";
import {
  HeaderDecodeError,
  caip2Matches,
  chainIdFromCaip2,
  decodeBase64Json,
  decodePaymentRequired,
  decodePaymentResponse,
  decodePaymentSignature,
  encodeBase64Json,
  encodePaymentRequired,
  encodePaymentResponse,
  encodePaymentSignature,
  isCaip2,
  paymentPayloadSchema,
  paymentRequirementsSchema,
  parseCaip2,
  toEip155,
  verifyRequestSchema,
  type PaymentPayload,
  type PaymentRequired,
} from "../../src";

const req = {
  scheme: "exact",
  network: "eip155:44005",
  amount: "10000",
  asset: "0x456569838f1d43009A91ebA4263147Afd7233483",
  payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
  maxTimeoutSeconds: 60,
  extra: { name: "tUSD8", version: "2" },
};

const payload: PaymentPayload = {
  x402Version: 2,
  resource: { url: "https://vendor.example/data", description: "data", mimeType: "application/json" },
  accepted: req,
  payload: {
    signature: "0x2d6a7588d6acca505cbf0d9a4a227e0c52c6c34008c8e8986a1283259764173608a2ce6496642e377d6da8dbbf5836e9bd15092f9ecab05ded3d6293af148b571c",
    authorization: {
      from: "0x857b06519E91e3A54538791bDbb0E22373e36b66",
      to: req.payTo,
      value: "10000",
      validAfter: "0",
      validBefore: "1740672154",
      nonce: "0xf3746613c2d920b5fdabc0856f2aeb2d4f88ee6037b8cc5d04a71a4462f13480",
    },
  },
};

describe("base64 JSON headers", () => {
  it("round-trips a PaymentPayload through PAYMENT-SIGNATURE", () => {
    const h = encodePaymentSignature(payload);
    expect(h).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(decodePaymentSignature(h)).toEqual(payload);
  });

  it("decodes the spec's own PAYMENT-REQUIRED example", () => {
    // from transports-v2/http.md
    const h =
      "eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOiJQQVlNRU5ULVNJR05BVFVSRSBoZWFkZXIgaXMgcmVxdWlyZWQiLCJyZXNvdXJjZSI6eyJ1cmwiOiJodHRwczovL2FwaS5leGFtcGxlLmNvbS9wcmVtaXVtLWRhdGEiLCJkZXNjcmlwdGlvbiI6IkFjY2VzcyB0byBwcmVtaXVtIG1hcmtldCBkYXRhIiwibWltZVR5cGUiOiJhcHBsaWNhdGlvbi9qc29uIn0sImFjY2VwdHMiOlt7InNjaGVtZSI6ImV4YWN0IiwibmV0d29yayI6ImVpcDE1NTo4NDUzMiIsImFtb3VudCI6IjEwMDAwIiwiYXNzZXQiOiIweDAzNkNiRDUzODQyYzU0MjY2MzRlNzkyOTU0MWVDMjMxOGYzZENGN2UiLCJwYXlUbyI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsIm1heFRpbWVvdXRTZWNvbmRzIjo2MCwiZXh0cmEiOnsibmFtZSI6IlVTREMiLCJ2ZXJzaW9uIjoiMiJ9fV19";
    const pr = decodePaymentRequired(h);
    expect(pr.x402Version).toBe(2);
    expect(pr.accepts[0]!.network).toBe("eip155:84532");
    expect(pr.accepts[0]!.amount).toBe("10000");
  });

  it("round-trips PAYMENT-REQUIRED and PAYMENT-RESPONSE, keeping our pending fields", () => {
    const pr: PaymentRequired = { x402Version: 2, error: "PAYMENT-SIGNATURE header is required", resource: { url: "https://x/y" }, accepts: [req] };
    expect(decodePaymentRequired(encodePaymentRequired(pr))).toEqual(pr);
    const resp = {
      success: false,
      errorReason: "settlement_pending",
      transaction: "0x" + "ab".repeat(32),
      network: "eip155:44005",
      status: "pending" as const,
      txHash: "0x" + "ab".repeat(32),
      settlementId: "eip3009:0xabc:0xdef",
    };
    expect(decodePaymentResponse(encodePaymentResponse(resp))).toEqual(resp);
  });

  it("accepts URL-safe base64 without padding", () => {
    const std = encodeBase64Json({ a: "ü~~~?" });
    const urlSafe = std.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(decodeBase64Json(urlSafe)).toEqual({ a: "ü~~~?" });
  });

  it("rejects non-base64, non-JSON and schema-invalid headers with plain messages", () => {
    expect(() => decodeBase64Json("not base64!")).toThrow(HeaderDecodeError);
    expect(() => decodeBase64Json(Buffer.from("{nope").toString("base64"))).toThrow(/not to JSON/);
    expect(() => decodePaymentSignature(encodeBase64Json({ ...payload, x402Version: 1 }))).toThrow(/x402Version/);
    expect(() => decodePaymentSignature(encodeBase64Json({ ...payload, accepted: { ...req, amount: "1.5" } }))).toThrow(/accepted.amount/);
  });
});

describe("schemas", () => {
  it("validates requirements", () => {
    expect(paymentRequirementsSchema.safeParse(req).success).toBe(true);
    expect(paymentRequirementsSchema.safeParse({ ...req, network: "44005" }).success).toBe(false);
    expect(paymentRequirementsSchema.safeParse({ ...req, amount: "-1" }).success).toBe(false);
    expect(paymentRequirementsSchema.safeParse({ ...req, maxTimeoutSeconds: 0 }).success).toBe(false);
  });

  it("validates a verify request envelope", () => {
    expect(verifyRequestSchema.safeParse({ x402Version: 2, paymentPayload: payload, paymentRequirements: req }).success).toBe(true);
    expect(verifyRequestSchema.safeParse({ x402Version: 2, paymentPayload: payload }).success).toBe(false);
  });

  it("keeps the method payload opaque at the envelope level", () => {
    const p = paymentPayloadSchema.parse({ ...payload, payload: { anything: 1 } });
    expect(p.payload).toEqual({ anything: 1 });
  });
});

describe("CAIP-2", () => {
  it("formats and parses eip155 ids", () => {
    expect(toEip155(44005)).toBe("eip155:44005");
    expect(chainIdFromCaip2("eip155:440050")).toBe(440050);
    expect(parseCaip2("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp").namespace).toBe("solana");
    expect(isCaip2("eip155:1")).toBe(true);
    expect(isCaip2("eip155")).toBe(false);
  });

  it("rejects non-EVM and malformed ids", () => {
    expect(() => chainIdFromCaip2("solana:abc")).toThrow(/not an EVM/);
    expect(() => chainIdFromCaip2("eip155:0x1")).toThrow();
    expect(() => toEip155(0)).toThrow();
  });

  it("matches wildcard patterns", () => {
    expect(caip2Matches("eip155:*", "eip155:44005")).toBe(true);
    expect(caip2Matches("eip155:*", "solana:x")).toBe(false);
    expect(caip2Matches("eip155:44005", "eip155:44005")).toBe(true);
  });
});
