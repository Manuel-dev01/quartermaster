/** Base64-JSON encoding of the x402 v2 HTTP headers (transports-v2/http.md). */
import type { z } from "zod";
import {
  describeZodError,
  paymentPayloadSchema,
  paymentRequiredSchema,
  settleResponseSchema,
  type PaymentPayload,
  type PaymentRequired,
  type SettleResponse,
} from "./schemas";

/** JSON → UTF-8 → standard base64 (with padding), as the spec's examples use. */
export function encodeBase64Json(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

/** Accepts standard or URL-safe base64, with or without padding. */
export function decodeBase64Json(header: string): unknown {
  const trimmed = header.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) throw new HeaderDecodeError("The header is not base64.");
  let json: string;
  try {
    json = Buffer.from(trimmed.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  } catch {
    throw new HeaderDecodeError("The header is not base64.");
  }
  try {
    return JSON.parse(json);
  } catch {
    throw new HeaderDecodeError("The header decodes, but not to JSON.");
  }
}

export class HeaderDecodeError extends Error {
  override name = "HeaderDecodeError";
}

function decodeWith<T>(schema: z.ZodType<T>, header: string, what: string): T {
  const parsed = schema.safeParse(decodeBase64Json(header));
  if (!parsed.success) throw new HeaderDecodeError(`The ${what} is malformed: ${describeZodError(parsed.error)}`);
  return parsed.data;
}

export const encodePaymentRequired = (v: PaymentRequired): string => encodeBase64Json(v);
export const encodePaymentSignature = (v: PaymentPayload): string => encodeBase64Json(v);
export const encodePaymentResponse = (v: SettleResponse): string => encodeBase64Json(v);

export const decodePaymentRequired = (h: string): PaymentRequired =>
  decodeWith(paymentRequiredSchema, h, "PAYMENT-REQUIRED header");
export const decodePaymentSignature = (h: string): PaymentPayload =>
  decodeWith(paymentPayloadSchema, h, "PAYMENT-SIGNATURE header");
export const decodePaymentResponse = (h: string): SettleResponse =>
  decodeWith(settleResponseSchema, h, "PAYMENT-RESPONSE header");
