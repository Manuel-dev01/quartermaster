/**
 * Webhook signatures, matching the header name of QDay's planned SDK.
 *
 *   x-qday-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw request body>")>
 *   x-qday-delivery-id: dlv_<uuid>   (stable across retries; dedupe on it)
 *   x-qday-event: receipt.created | receipt.stage_changed | receipt.orphaned | payment.status
 *
 * Signing string: the decimal timestamp, a literal ".", then the exact bytes of the body as sent (UTF-8 JSON).
 * Receivers should recompute over the raw body (not re-serialised JSON), compare in constant time, and reject
 * timestamps more than 5 minutes from their clock to stop replays.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "x-qday-signature";
export const DELIVERY_HEADER = "x-qday-delivery-id";
export const EVENT_HEADER = "x-qday-event";
export const DEFAULT_TOLERANCE_S = 300;

export function newWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("hex")}`;
}

export function hmacHex(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
}

export function signatureHeader(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${hmacHex(secret, timestamp, body)}`;
}

export type VerifyResult = { ok: true; timestamp: number } | { ok: false; reason: string };

export function verifySignature(secret: string, header: string | null | undefined, body: string, opts: { nowS?: number; toleranceS?: number } = {}): VerifyResult {
  if (!header) return { ok: false, reason: `missing ${SIGNATURE_HEADER} header` };
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.trim().split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) return { ok: false, reason: "malformed signature header (want t=<unix>,v1=<hex>)" };
  const now = opts.nowS ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - t) > (opts.toleranceS ?? DEFAULT_TOLERANCE_S)) return { ok: false, reason: "signature timestamp is too old or in the future" };
  const want = Buffer.from(hmacHex(secret, t, body), "hex");
  const got = Buffer.from(parts.v1, "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: "signature doesn't match the body" };
  return { ok: true, timestamp: t };
}
