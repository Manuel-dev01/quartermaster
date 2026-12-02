/**
 * Hono merchant middleware: `paywall({ price, payTo, … })`.
 *
 *   no PAYMENT-SIGNATURE          → 402 + PAYMENT-REQUIRED
 *   malformed header              → 400
 *   valid → /verify → handler → /settle → 200 + PAYMENT-RESPONSE
 *   settle pending                → 402 + PAYMENT-RESPONSE {status:"pending", txHash, settlementId};
 *                                   the client polls /settlements/:id and may retry with the SAME header
 *   same header after delivery    → 402 (replay rejected)
 */
import type { Context, MiddlewareHandler } from "hono";
import { getAddress, parseUnits, type Address } from "viem";
import {
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  TUSD8,
  X402_VERSION,
  type AssetDescriptor,
  type AssetTransferMethod,
} from "./constants";
import { methodOf } from "./client";
import { HeaderDecodeError, decodePaymentSignature, encodePaymentRequired, encodePaymentResponse } from "./headers";
import { paymentKey } from "./keys";
import {
  settleResponseSchema,
  supportedResponseSchema,
  verifyResponseSchema,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type SettleResponse,
  type SupportedResponse,
  type VerifyResponse,
} from "./schemas";

/** Remembers which payments this merchant has served, so a replayed header is refused. */
export interface DeliveryStore {
  get(key: string): "pending" | "delivered" | undefined | Promise<"pending" | "delivered" | undefined>;
  set(key: string, state: "pending" | "delivered"): void | Promise<void>;
  delete(key: string): void | Promise<void>;
}

export class MemoryDeliveryStore implements DeliveryStore {
  private m = new Map<string, "pending" | "delivered">();
  constructor(private readonly max = 100_000) {}
  get(key: string) {
    return this.m.get(key);
  }
  set(key: string, state: "pending" | "delivered") {
    if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value!);
    this.m.set(key, state);
  }
  delete(key: string) {
    this.m.delete(key);
  }
}

export interface PaywallOptions {
  /** Human units of the asset ("0.01", "$0.01", 0.01), or atomic units as a bigint. */
  price: string | number | bigint;
  payTo: Address;
  asset?: AssetDescriptor;
  description?: string;
  mimeType?: string;
  serviceName?: string;
  facilitatorUrl: string;
  /** Transfer methods to offer, in preference order. Default: eip3009 then erc7710 (if the facilitator supports it). */
  methods?: AssetTransferMethod[];
  /** Seller hints merged into every `accepts[].extra` (e.g. `{ erc8004AgentId: "1" }`). Can't override the
   *  protocol keys (name, version, assetTransferMethod, delegationManager, delegate). Buyers must check hints
   *  against a typed source (the ERC-8004 registry) before relying on them. */
  extra?: Record<string, string | number | boolean>;
  maxTimeoutSeconds?: number;
  /** CAIP-2 network; defaults to the facilitator's first `exact` kind. */
  network?: string;
  /** Override how the resource URL is reported (e.g. behind a proxy). */
  resourceUrl?: (c: Context) => string;
  deliveries?: DeliveryStore;
  /** Injected for tests (e.g. `(url, init) => facilitatorApp.request(url, init)`). */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  onEvent?: (e: { stage: string; key?: string; detail?: unknown }) => void;
}

export function toAtomic(price: PaywallOptions["price"], decimals: number): bigint {
  if (typeof price === "bigint") return price;
  const s = String(price).trim().replace(/^\$/, "");
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`Price "${price}" isn't a plain decimal amount.`);
  return parseUnits(s, decimals);
}

const EXPOSE = [HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE];
const PROTOCOL_EXTRA_KEYS = new Set(["name", "version", "assetTransferMethod", "delegationManager", "delegate"]);

function exposeHeaders(h: Headers) {
  const cur = (h.get("Access-Control-Expose-Headers") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const e of EXPOSE) if (!cur.some((c) => c.toLowerCase() === e.toLowerCase())) cur.push(e);
  h.set("Access-Control-Expose-Headers", cur.join(", "));
}

function sameRequirement(a: PaymentRequirements, b: PaymentRequirements): boolean {
  return (
    a.scheme === b.scheme &&
    a.network === b.network &&
    a.amount === b.amount &&
    a.asset.toLowerCase() === b.asset.toLowerCase() &&
    a.payTo.toLowerCase() === b.payTo.toLowerCase() &&
    methodOf(a) === methodOf(b)
  );
}

const isPending = (s: SettleResponse) => s.status === "pending" || s.errorReason === "settlement_pending";

export function paywall(o: PaywallOptions): MiddlewareHandler {
  const asset = o.asset ?? TUSD8;
  const amount = toAtomic(o.price, asset.decimals).toString();
  const payTo = getAddress(o.payTo);
  const sellerHints = Object.fromEntries(Object.entries(o.extra ?? {}).filter(([k]) => !PROTOCOL_EXTRA_KEYS.has(k)));
  const base = o.facilitatorUrl.replace(/\/+$/, "");
  const f = o.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const deliveries = o.deliveries ?? new MemoryDeliveryStore();
  const inflight = new Set<string>();
  const emit = (stage: string, key?: string, detail?: unknown) => o.onEvent?.({ stage, key, detail });
  let supported: Promise<SupportedResponse> | undefined;

  // Bounded waits on the facilitator: a stalled one answers 503 / 500 / "pending" instead of holding the buyer's
  // request open. Settle gets the longest (it waits for the receipt); its timeout lands in the safe pending path below.
  const LIMIT_MS: Record<string, number> = { "/supported": 10_000, "/verify": 20_000, "/settle": 60_000 };
  const post = async <T>(path: string, body: unknown, schema: { parse: (v: unknown) => T }): Promise<T> => {
    const res = await f(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(LIMIT_MS[path] ?? 30_000) });
    return schema.parse(await res.json());
  };

  const getSupported = (): Promise<SupportedResponse> => {
    supported ??= f(`${base}/supported`, { signal: AbortSignal.timeout(LIMIT_MS["/supported"]!) })
      .then(async (r) => supportedResponseSchema.parse(await r.json()))
      .catch((e) => {
        supported = undefined; // try again on the next request
        throw e;
      });
    return supported;
  };

  const accepts = async (): Promise<PaymentRequirements[]> => {
    const s = await getSupported();
    const kind = s.kinds.find((k) => k.scheme === "exact" && (!o.network || k.network === o.network));
    if (!kind) throw new Error(`The facilitator doesn't support exact payments on ${o.network ?? "any network"}.`);
    const offered = (kind.extra?.assetTransferMethods as string[] | undefined) ?? ["eip3009"];
    const methods = (o.methods ?? ["eip3009", "erc7710"]).filter((m) => offered.includes(m));
    return methods.map((m) => {
      const extra: Record<string, unknown> = { ...sellerHints, name: asset.eip712.name, version: asset.eip712.version };
      if (m === "erc7710") {
        extra.assetTransferMethod = "erc7710";
        extra.delegationManager = (kind.extra?.delegationManagers as string[] | undefined)?.[0];
        extra.delegate = kind.extra?.delegate;
      }
      return { scheme: "exact", network: kind.network, amount, asset: asset.address, payTo, maxTimeoutSeconds: o.maxTimeoutSeconds ?? 60, extra };
    });
  };

  const challenge = (c: Context, acc: PaymentRequirements[], error: string, status: 400 | 402 = 402, extraBody: Record<string, unknown> = {}) => {
    const pr: PaymentRequired = {
      x402Version: X402_VERSION,
      error,
      resource: {
        url: o.resourceUrl?.(c) ?? c.req.url,
        ...(o.description ? { description: o.description } : {}),
        ...(o.mimeType ? { mimeType: o.mimeType } : {}),
        ...(o.serviceName ? { serviceName: o.serviceName } : {}),
      },
      accepts: acc,
    };
    const res = c.json({ ...pr, ...extraBody }, status);
    res.headers.set(HEADER_PAYMENT_REQUIRED, encodePaymentRequired(pr));
    res.headers.set("Cache-Control", "no-store");
    exposeHeaders(res.headers);
    return res;
  };

  const settlementFailed = (c: Context, s: SettleResponse) => {
    const body = isPending(s)
      ? {
          error: s.errorMessage ?? "Payment sent, not yet confirmed.",
          status: "pending",
          txHash: s.txHash ?? s.transaction,
          settlementId: s.settlementId,
          poll: s.settlementId ? `${base}/settlements/${encodeURIComponent(s.settlementId)}` : undefined,
          retry: "Retry this request with the same PAYMENT-SIGNATURE header once the settlement is confirmed.",
        }
      : { error: s.errorMessage ?? "The payment couldn't be settled. Nothing was delivered.", errorReason: s.errorReason };
    const res = c.json(body, 402);
    res.headers.set(HEADER_PAYMENT_RESPONSE, encodePaymentResponse(s));
    res.headers.set("Cache-Control", "no-store");
    exposeHeaders(res.headers);
    return res;
  };

  const attachReceipt = (c: Context, s: SettleResponse) => {
    const res = new Response(c.res.body, c.res);
    res.headers.set(HEADER_PAYMENT_RESPONSE, encodePaymentResponse(s));
    exposeHeaders(res.headers);
    c.res = res;
  };

  const settle = (payment: PaymentPayload, req: PaymentRequirements) =>
    post("/settle", { x402Version: X402_VERSION, paymentPayload: payment, paymentRequirements: req }, settleResponseSchema);

  return async (c, next) => {
    if (c.req.method === "OPTIONS") return next(); // preflight never pays
    let acc: PaymentRequirements[];
    try {
      acc = await accepts();
    } catch (e) {
      emit("facilitator-unreachable", undefined, String(e));
      return c.json({ error: "The payment service is unreachable right now. Nothing was charged; try again shortly." }, 503);
    }
    const header = c.req.header(HEADER_PAYMENT_SIGNATURE);
    if (!header) return challenge(c, acc, `${HEADER_PAYMENT_SIGNATURE} header is required`);

    let payment: PaymentPayload;
    try {
      payment = decodePaymentSignature(header);
    } catch (e) {
      return challenge(c, acc, e instanceof HeaderDecodeError ? e.message : "The PAYMENT-SIGNATURE header is malformed.", 400);
    }
    const req = acc.find((a) => sameRequirement(a, payment.accepted));
    if (!req) return challenge(c, acc, "The payment doesn't match any of this resource's payment options (amount, payee, token, network or method).");
    const key = paymentKey(payment);
    if (!key) return challenge(c, acc, "The payment payload is malformed.", 400);
    if (inflight.has(key)) return challenge(c, acc, "This payment is already being processed for another request.");
    inflight.add(key);
    try {
      const prior = await deliveries.get(key);
      if (prior === "delivered") {
        emit("replay-rejected", key);
        return challenge(c, acc, "This payment has already been used for an earlier request. Replays are rejected; make a new payment.");
      }

      if (prior === "pending") {
        // A retry of a payment whose settle was pending: the facilitator returns the stored result, never a 2nd tx.
        const s = await settle(payment, req);
        emit("settle-retry", key, s);
        if (!s.success) {
          if (!isPending(s)) await deliveries.delete(key);
          return settlementFailed(c, s);
        }
        await deliveries.set(key, "delivered");
        await next();
        attachReceipt(c, s);
        return;
      }

      let v: VerifyResponse;
      try {
        v = await post("/verify", { x402Version: X402_VERSION, paymentPayload: payment, paymentRequirements: req }, verifyResponseSchema);
      } catch (e) {
        emit("verify-error", key, String(e));
        return c.json({ error: "The payment service failed while checking the payment. Nothing was charged." }, 500);
      }
      emit("verified", key, v);
      if (!v.isValid) return challenge(c, acc, v.invalidMessage ?? v.invalidReason ?? "The payment is invalid.", 402, { invalidReason: v.invalidReason });

      await next();
      if (c.res.status >= 400) {
        emit("handler-failed", key, c.res.status);
        return; // the resource failed: don't charge
      }

      let s: SettleResponse;
      try {
        s = await settle(payment, req);
      } catch (e) {
        emit("settle-error", key, String(e));
        await deliveries.set(key, "pending");
        c.res = c.json(
          { error: "The payment service didn't answer while settling. Retry with the same PAYMENT-SIGNATURE header; it can't be charged twice.", status: "pending" },
          402,
        );
        return;
      }
      emit("settled", key, s);
      if (!s.success) {
        if (isPending(s)) await deliveries.set(key, "pending");
        c.res = settlementFailed(c, s);
        return;
      }
      await deliveries.set(key, "delivered");
      attachReceipt(c, s);
    } finally {
      inflight.delete(key);
    }
  };
}
