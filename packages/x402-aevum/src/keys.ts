/** The idempotency key of a payment, computed from the payload alone (no RPC). Same key the ledger uses. */
import { getAddress } from "viem";
import { decodePermissionContext, delegationHash } from "./delegation";
import { eip3009Key, erc7710Key } from "./ledger";
import { eip3009PayloadSchema, erc7710PayloadSchema, type PaymentPayload } from "./schemas";

/** `eip3009:<payer>:<nonce>` or `erc7710:<leafHash>`; undefined when the payload is malformed. */
export function paymentKey(payload: PaymentPayload): string | undefined {
  const method = (payload.accepted.extra?.assetTransferMethod ?? "eip3009") as string;
  if (method === "eip3009") {
    const e = eip3009PayloadSchema.safeParse(payload.payload);
    return e.success ? eip3009Key(getAddress(e.data.authorization.from), e.data.authorization.nonce) : undefined;
  }
  if (method === "erc7710") {
    const e = erc7710PayloadSchema.safeParse(payload.payload);
    if (!e.success) return undefined;
    try {
      const chain = decodePermissionContext(e.data.permissionContext);
      return chain[0] ? erc7710Key(delegationHash(chain[0])) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}
