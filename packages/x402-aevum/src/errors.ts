/**
 * x402 error codes (spec §9) plus the few we add, each with a plain-language explanation.
 * Clients match on the code; the message is for people and may change.
 */

export const REASONS = {
  // spec §9
  insufficient_funds: "The payer doesn't have enough of the token to cover this payment.",
  invalid_exact_evm_payload_authorization_valid_after: "The payment authorization isn't valid yet (its start time is in the future).",
  invalid_exact_evm_payload_authorization_valid_before: "The payment authorization has expired, or expires too soon to settle safely.",
  invalid_exact_evm_payload_authorization_value_mismatch: "The signed amount doesn't match the price asked for.",
  invalid_exact_evm_payload_signature: "The payment signature isn't valid for this payer.",
  invalid_exact_evm_payload_recipient_mismatch: "The payment is addressed to a different recipient than the seller asked for.",
  invalid_network: "This payment is for a network the facilitator doesn't serve.",
  invalid_payload: "The payment payload is malformed.",
  invalid_payment_requirements: "The payment requirements are malformed or don't match what was paid for.",
  invalid_scheme: "This payment scheme isn't supported here.",
  unsupported_scheme: "This payment scheme or transfer method isn't supported by the facilitator.",
  invalid_x402_version: "Only x402 version 2 is supported.",
  invalid_transaction_state: "The settlement transaction failed on chain.",
  unexpected_verify_error: "Something went wrong while checking the payment. Nothing was charged.",
  unexpected_settle_error: "Something went wrong while settling the payment.",
  settlement_pending: "The payment was sent to the chain but isn't confirmed yet. Check the transaction before retrying.",
  // ours (namespaced to the exact/evm family, like the spec's)
  invalid_exact_evm_payload_asset_mismatch: "The payment is in a different token than the seller asked for.",
  invalid_exact_evm_payload_nonce_used: "This payment authorization has already been used or cancelled. A payment can't be spent twice.",
  invalid_exact_evm_payload_delegation: "The delegation chain doesn't authorize this payment.",
  invalid_exact_evm_payload_delegation_manager: "The payment names a delegation manager this facilitator doesn't trust.",
  invalid_exact_evm_payload_delegation_used: "This single-use payment delegation has already been redeemed. A payment can't be spent twice.",
  invalid_exact_evm_payload_gas: "Settling this payment would cost far more gas than a token transfer should, so it was refused.",
  payment_in_progress: "This exact payment is already being settled. Wait for that result instead of sending it again.",
  rate_limited: "Too many payment requests right now. Wait a moment and try again.",
  relayer_unavailable: "The facilitator can't send transactions right now (its relayer is out of gas money or unreachable). Nothing was charged.",
} as const;

export type ReasonCode = keyof typeof REASONS;

export function reasonMessage(code: ReasonCode, detail?: string): string {
  return detail ? `${REASONS[code]} ${detail}` : REASONS[code];
}

/** An error that carries an x402 reason code and a plain-language message. */
export class X402Error extends Error {
  override name = "X402Error";
  constructor(
    readonly reason: ReasonCode,
    detail?: string,
    readonly cause_?: unknown,
  ) {
    super(reasonMessage(reason, detail));
  }
}

/**
 * Revert strings and custom errors from tUSD8, the DelegationManager and our enforcers, in plain language.
 * Matched by substring against the decoded revert reason.
 */
const REVERT_TRANSLATIONS: [RegExp, string][] = [
  [/authorization is used or canceled/i, "This payment authorization has already been used or cancelled."],
  [/invalid signature/i, "The payment signature isn't valid for this payer."],
  [/authorization is not yet valid/i, "The payment authorization isn't valid yet."],
  [/authorization is expired/i, "The payment authorization has expired."],
  [/transfer amount exceeds balance/i, "The payer doesn't have enough tokens."],
  [/blacklisted/i, "The token issuer has blocked one of the accounts in this payment."],
  [/paused/i, "Payments are paused (the token or the delegation manager is paused)."],
  [/CannotUseADisabledDelegation/, "A delegation in this chain has been revoked."],
  [/InvalidDelegate/, "The delegation chain isn't addressed to this facilitator, or its links don't connect."],
  [/InvalidAuthority/, "The delegation chain's links don't connect to a root grant."],
  [/InvalidEOASignature|InvalidERC1271Signature|EmptySignature/, "A delegation in the chain has an invalid signature."],
  [/ERC20TransferAmountEnforcer:allowance-exceeded/, "This payment would exceed a spending cap in the delegation chain."],
  [/ERC20PeriodTransferEnforcer:transfer-not-started/, "This budget's spending period hasn't started yet."],
  [/ERC20PeriodTransferEnforcer/, "This payment would exceed a per-period spending limit."],
  [/LimitedCallsEnforcer:limit-exceeded/, "This single-use payment delegation has already been redeemed."],
  [/RedeemerEnforcer:unauthorized-redeemer/, "The delegation chain doesn't let this facilitator redeem it."],
  [/TimestampEnforcer/, "A delegation in the chain has expired or isn't active yet."],
  [/AllowedTargetsEnforcer|AllowedMethodsEnforcer|ValueLteEnforcer/, "The delegation chain doesn't allow this kind of transfer."],
  [/VerifiedPayeeEnforcer:payee-not-allowlisted|VerifiedPayeeEnforcer:payee-not-verified/, "The payee isn't on the verified payee list for this budget."],
  [/VerifiedPayeeEnforcer/, "The payee check on this budget failed."],
  [/CircuitBreakerEnforcer:realm-tripped/, "A guardian has frozen this treasury's budgets (circuit breaker tripped)."],
  [/CircuitBreakerEnforcer:delegation-tripped/, "A guardian has frozen this branch of the budget (circuit breaker tripped)."],
  [/CircuitBreakerEnforcer:delegator-quarantined|CircuitBreakerEnforcer:redeemer-quarantined/, "A guardian has quarantined an agent in this chain."],
  [/PurposeTagEnforcer/, "The payment's purpose tag (invoice id) is missing or doesn't match the one the delegation was signed for."],
];

export function translateRevert(reason: string | undefined): string {
  if (!reason) return "The transaction would revert.";
  for (const [re, msg] of REVERT_TRANSLATIONS) if (re.test(reason)) return `${msg} (${reason})`;
  return `The transaction would revert: ${reason}`;
}
