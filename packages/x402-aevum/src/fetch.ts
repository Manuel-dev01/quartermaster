/**
 * `fetch` that pays x402 v2 challenges. On a 402 it reads PAYMENT-REQUIRED, asks `pay` for a payload,
 * and retries with PAYMENT-SIGNATURE. If the seller answers `status: "pending"` (settle tx not yet
 * confirmed), it waits and retries with the *same* header: the facilitator's ledger returns the stored
 * result for that payment and never broadcasts a second transaction.
 */
import { HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, HEADER_PAYMENT_SIGNATURE } from "./constants";
import { decodePaymentRequired, decodePaymentResponse, encodePaymentSignature } from "./headers";
import { paymentRequiredSchema, type PaymentPayload, type PaymentRequired, type SettleResponse } from "./schemas";

export interface PayingFetchOptions {
  /** Build a payment for the challenge, or return undefined to decline (the 402 is returned as is). */
  pay: (challenge: PaymentRequired, response: Response) => Promise<PaymentPayload | undefined>;
  fetch?: typeof fetch;
  /** Retries of the same PAYMENT-SIGNATURE while settlement is pending. */
  pendingRetries?: number;
  pendingDelayMs?: number;
  /** Called on every status change, for UIs and logs (signed → submitted → sequenced …). */
  onStatus?: (s: { stage: "challenged" | "signed" | "pending" | "settled" | "failed"; detail?: unknown }) => void;
}

export interface PaidResponse {
  response: Response;
  /** The decoded PAYMENT-RESPONSE, when the seller sent one. */
  settlement?: SettleResponse;
  /** The payment that was sent, if any. */
  payment?: PaymentPayload;
}

export async function readPaymentRequired(res: Response): Promise<PaymentRequired | undefined> {
  const h = res.headers.get(HEADER_PAYMENT_REQUIRED);
  if (h) return decodePaymentRequired(h);
  try {
    const parsed = paymentRequiredSchema.safeParse(await res.clone().json());
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function readPaymentResponse(res: Response): SettleResponse | undefined {
  const h = res.headers.get(HEADER_PAYMENT_RESPONSE);
  return h ? decodePaymentResponse(h) : undefined;
}

export async function fetchWithPayment(input: string | URL, init: RequestInit = {}, o: PayingFetchOptions): Promise<PaidResponse> {
  const f = o.fetch ?? fetch;
  const first = await f(input, init);
  if (first.status !== 402) return { response: first };
  const challenge = await readPaymentRequired(first);
  if (!challenge) return { response: first };
  o.onStatus?.({ stage: "challenged", detail: challenge });
  const payment = await o.pay(challenge, first);
  if (!payment) return { response: first };
  o.onStatus?.({ stage: "signed" });
  const header = encodePaymentSignature(payment);
  const withPayment = (): RequestInit => {
    const headers = new Headers(init.headers);
    headers.set(HEADER_PAYMENT_SIGNATURE, header);
    return { ...init, headers };
  };
  const retries = o.pendingRetries ?? 5;
  for (let i = 0; ; i++) {
    const res = await f(input, withPayment());
    const settlement = readPaymentResponse(res);
    const pending = settlement?.status === "pending" || settlement?.errorReason === "settlement_pending";
    if (!pending || i >= retries) {
      o.onStatus?.({ stage: res.ok && settlement?.success !== false ? "settled" : pending ? "pending" : "failed", detail: settlement });
      return { response: res, settlement, payment };
    }
    o.onStatus?.({ stage: "pending", detail: settlement });
    await new Promise((r) => setTimeout(r, o.pendingDelayMs ?? 2_000));
  }
}
