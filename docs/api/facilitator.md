# Facilitator API (x402 v2 on Aevum)

A public x402 v2 facilitator for QDay Aevum testnet: `exact` payments in tUSD8 on `eip155:44005`, through two transfer
methods.

| Method | Payer | Settles with |
|---|---|---|
| `eip3009` | An EOA, or a deployed smart account (ERC-1271, e.g. Kernel v3.1) | tUSD8 `transferWithAuthorization(…, bytes signature)` |
| `erc7710` | A delegated budget: a MetaMask Delegation Framework chain ending in a single-use leaf to our relayer | `KernelDelegationManager.redeemDelegations` |

**Base URL:** `https://backend-production-0fb17e65.up.railway.app/facilitator`
(locally: `http://127.0.0.1:8402`, or `:18402` under `scripts/demo-up.sh`).

Code: the HTTP service is [`services/facilitator/src/app.ts`](../../services/facilitator/src/app.ts); the logic is
`Facilitator` in [`packages/x402-aevum/src/facilitator.ts`](../../packages/x402-aevum/src/facilitator.ts). Spec:
[x402 v2](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md).

> **Testnet service.** It runs on one Railway service with a testnet relayer. There is no SLA; gas is topped up by
> hand. Use it to build and test on Aevum, not for anything of value.

## Contents
- [Routes](#routes)
- [GET /supported](#get-supported)
- [POST /verify](#post-verify)
- [POST /settle](#post-settle)
- [GET /settlements/:id](#get-settlementsid)
- [GET /health](#get-health)
- [Error codes](#error-codes)
- [Idempotency](#idempotency)
- [The pending flow](#the-pending-flow)
- [Limits](#limits)
- [Configuration](#configuration)

## Routes

| Route | CORS | Purpose |
|---|---|---|
| `GET /supported` | any origin | Kinds this facilitator settles, and its signer |
| `POST /verify` | console origin(s) | Read-only check and chain simulation (x402 v2 §7.1) |
| `POST /settle` | none (server to server) | Verify again, broadcast, wait for the receipt (x402 v2 §7.2) |
| `GET /settlements/:id` | any origin | Status, tx, explorer link and event history of one settlement |
| `GET /health` | any origin | Relayer gas, chain head, queue depth, pending settlements |

Bodies are JSON. `/verify` and `/settle` take the same request:
```json
{ "x402Version": 2, "paymentPayload": { … }, "paymentRequirements": { … } }
```
A malformed body gets HTTP 400 with `invalid_payload` (or `invalid_x402_version`). Otherwise both routes answer HTTP
200 and report the outcome in the body.

## GET /supported
```bash
curl -s https://backend-production-0fb17e65.up.railway.app/facilitator/supported
```
```json
{
  "kinds": [{
    "x402Version": 2, "scheme": "exact", "network": "eip155:44005",
    "extra": {
      "assetTransferMethods": ["eip3009", "erc7710"],
      "assets": [{ "address": "0x456569838f1d43009A91ebA4263147Afd7233483", "symbol": "tUSD8", "decimals": 6, "name": "tUSD8", "version": "2" }],
      "delegationManagers": ["0xD2cB139905fbe06fc8770905D8ba3d77D9e98008"],
      "delegate": "0x1dD58Fb4531b58DC4C84b7bEB2F4F693eEBF5ACD"
    }
  }],
  "extensions": [],
  "signers": { "eip155:*": ["0x1dD58Fb4531b58DC4C84b7bEB2F4F693eEBF5ACD"] }
}
```
`delegationManagers` and `delegate` aren't in the spec: an `erc7710` payer needs them to build its leaf (the leaf's
delegate and `Redeemer` caveat must be this relayer). Our paywall copies them into each `accepts[].extra`.

## POST /verify
Read-only: nothing is sent and nothing is charged.

**Checks for both methods:** scheme `exact`, network, method, `amount`, `payTo`, `asset`, and that the payload agrees
with the requirements.

**`eip3009`:** `authorization.to == payTo`, `value == amount`; `validAfter ≤ now` and `validBefore > now + 6 s`;
`authorizationState(from, nonce)` is false; the payer's balance covers it; the signature recovers to the payer (EOA) or
`isValidSignature` returns the magic value (contract payer); and an `eth_call` of the settle tx from the relayer passes.

**`erc7710`:** the DelegationManager is on the allowlist; the permission context decodes as `Delegation[]` (leaf
first); the chain is non-empty and at most 8 links; the leaf's delegate is our relayer; the root has `ROOT_AUTHORITY`
and its delegator equals `payload.delegator`; the links connect; the single-use leaf is unspent; the delegator's
balance covers it; and `redeemDelegations` simulates cleanly. **The facilitator builds the execution itself**
(`asset.transfer(payTo, amount)`), so a chain can only ever be redeemed for the transfer the seller asked for.

Answer:
```json
{ "isValid": false, "invalidReason": "invalid_exact_evm_payload_delegation",
  "invalidMessage": "The payee isn't on the verified payee list for this budget. (VerifiedPayeeEnforcer:payee-not-verified)",
  "payer": "0xC19314F353a846E5E3332c69B596CC7731295A68" }
```
`invalidMessage` is plain language with the raw revert in brackets; match on `invalidReason`. The judge sandbox uses
`/verify` to show refusals without spending gas ([G4](../evidence/G4-44005.md#break-it-attempts-all-refused-by-the-real-stack-not-by-the-page)).

## POST /settle
1. Runs the `/verify` checks again (`received → verified`).
2. Sizes the tx with `eth_estimateGas`. A settle estimated above **300k gas (eip3009)** or **1.5M gas (erc7710)** is
   refused as `invalid_exact_evm_payload_gas`: a token transfer should never cost that much.
3. Signs a **legacy** tx in a single-flight nonce queue, **writes it to the ledger (`submitted`, raw tx included)**,
   and only then broadcasts.
4. On the receipt (`sequenced`) it checks for `Transfer(payer → payTo, amount)`, then marks the settlement `settled`.
5. If no receipt arrives within `QM_RECEIPT_TIMEOUT_MS` (20 s), it answers `settlement_pending` with the tx hash.

Success:
```json
{
  "success": true, "transaction": "0x3345f669…252b", "network": "eip155:44005",
  "payer": "0xC19314F353a846E5E3332c69B596CC7731295A68", "amount": "10000",
  "status": "settled", "txHash": "0x3345f669…252b", "settlementId": "erc7710:0xdc27…",
  "extensions": { "quartermaster": { "settlementId": "erc7710:0xdc27…", "status": "sequenced", "replayed": false,
    "explorerUrl": "https://explorer-test.qday.info/tx/0x3345f669…" } }
}
```
`status`, `txHash`, `settlementId` and `extensions.quartermaster` are our additions; everything else is the spec's
`SettleResponse`. `replayed: true` means this answer is the stored result of an earlier settle and no tx was sent.

Failure: `{ "success": false, "errorReason": "<code>", "errorMessage": "<plain language>", "transaction": "", "network": "eip155:44005" }`.

## GET /settlements/:id
Ids are `eip3009:<payer>:<nonce>` or `erc7710:<leafHash>` (URL-encode the colons if your client needs it).
```json
{
  "id": "erc7710:0xdc271d9d…", "method": "erc7710", "state": "settled", "status": "verified",
  "payer": "0xC193…5A68", "payTo": "0xfD0f…4c29", "asset": "0x4565…3483", "amount": "10000", "network": "eip155:44005",
  "transaction": "0x3429bf73…", "explorerUrl": "https://explorer-test.qday.info/tx/0x3429bf73…", "blockNumber": "3682226",
  "finality": "verified", "settledBy": "self", "errorReason": null, "errorMessage": null, "attempts": 1,
  "createdAt": "…", "updatedAt": "…",
  "events": [{ "state": "received", "detail": null, "at": "…" }, { "state": "submitted", "detail": "signed relayer nonce 13", "at": "…" }, …]
}
```
`status` is the user-facing lifecycle: **signed → submitted → sequenced → verified** (verified = the batch's ZK proof
landed, read with `zkevm_*`; it stays `sequenced` on a local anvil fork), or **failed**. 404 for an unknown id.

## GET /health
```json
{ "ok": true, "network": "eip155:44005", "relayer": "0x1dD58Fb4531b58DC4C84b7bEB2F4F693eEBF5ACD",
  "relayerGasWei": "…", "head": "…", "methods": ["eip3009", "erc7710"], "queueDepth": 0, "pendingSettlements": 0 }
```
HTTP 503 with `ok: false` when the RPC can't be read (`relayerGasWei` and `head` are then null).

## Error codes
Codes from the spec (§9) plus our own, all with plain-language messages in
[`packages/x402-aevum/src/errors.ts`](../../packages/x402-aevum/src/errors.ts). Clients should match on the code; the
message is for people and may change.

| Code | Meaning |
|---|---|
| `insufficient_funds` | The payer doesn't have enough tUSD8 |
| `invalid_exact_evm_payload_authorization_valid_after` / `_valid_before` | The authorization isn't valid yet / has expired or expires within 6 s |
| `invalid_exact_evm_payload_authorization_value_mismatch` | Signed amount ≠ price |
| `invalid_exact_evm_payload_signature` | Bad signature for this payer |
| `invalid_exact_evm_payload_recipient_mismatch` | Paid to someone other than `payTo` |
| `invalid_network`, `invalid_scheme`, `unsupported_scheme`, `invalid_x402_version` | Wrong network, scheme, method or version |
| `invalid_payload`, `invalid_payment_requirements` | Malformed request |
| `invalid_transaction_state` | The settle tx reverted |
| `unexpected_verify_error`, `unexpected_settle_error` | Our bug or an RPC failure; nothing was charged by verify |
| `settlement_pending` | Sent but not confirmed yet: **check the tx before retrying** (see below) |
| `invalid_exact_evm_payload_asset_mismatch` *(ours)* | Paid in a different token |
| `invalid_exact_evm_payload_nonce_used` *(ours)* | This EIP-3009 authorization was already used or cancelled |
| `invalid_exact_evm_payload_delegation` *(ours)* | The chain doesn't authorize this payment; the message names the caveat (cap, expiry, payee, breaker, revoked …) |
| `invalid_exact_evm_payload_delegation_manager` *(ours)* | A DelegationManager this facilitator doesn't trust |
| `invalid_exact_evm_payload_delegation_used` *(ours)* | This single-use leaf was already redeemed |
| `invalid_exact_evm_payload_gas` *(ours)* | Settling would cost far more gas than a transfer should |
| `payment_in_progress` *(ours)* | The same payment is being settled right now; wait for that result |
| `rate_limited` *(ours)* | Too many requests (see [Limits](#limits)) |
| `relayer_unavailable` *(ours)* | The relayer is out of gas or unreachable; nothing was charged |

Chain reverts are translated too (`translateRevert`): for example `CannotUseADisabledDelegation()` → "A delegation in
this chain has been revoked.", `CircuitBreakerEnforcer:delegation-tripped` → "A guardian has frozen this branch of the
budget (circuit breaker tripped).", `ERC20PeriodTransferEnforcer:transfer-not-started` → "This budget's spending period
hasn't started yet."

## Idempotency
Every payment has one ledger key:
- `eip3009:<payer>:<nonce>`: the **EIP-3009 nonce is the idempotency key**;
- `erc7710:<leafHash>`: the single-use leaf's hash.

A second `/settle` with the same key returns the stored result with `replayed: true` and **never sends a second
transaction**, including when two calls race. The ledger is SQLite (`node:sqlite`) on a persistent volume.

A row that was `submitted` but has no final answer (a crash, a lost RPC response) is **reconciled before anything is
re-sent**, in this order:
1. the receipt of our tx;
2. whether our tx is still in the mempool;
3. whether the authorization / leaf was consumed on chain. If someone else's tx consumed it, it's accepted only if it
   paid `payTo` exactly (`settledBy: "other"`);
4. whether our relayer nonce was taken by another tx; if so the row fails safely and a later settle may try again;
5. otherwise the **identical** raw tx is broadcast again (same hash, so it can't double-spend).

The service runs this on a timer (`QM_RECONCILE_INTERVAL_MS`, 15 s). Evidence: the replay case on Aevum (relayer
nonce 14 → 14, leaf redeemed once, [red team case 05](../evidence/redteam-44005.md#05-replay-replay-the-same-x402-payment-header-used-again)),
and the RPC-timeout-mid-settle case on the fork (the answer to `eth_sendRawTransaction` was dropped; one tx, one
transfer, [case 09](../evidence/redteam-440050.md)).

## The pending flow
When a settle isn't confirmed within the timeout:
1. The facilitator answers `success: false, errorReason: "settlement_pending", status: "pending", txHash, settlementId`.
2. The merchant (our paywall) answers the buyer **402** with that `PAYMENT-RESPONSE`, and a `poll` URL in the body.
3. The buyer polls `GET /settlements/:id` and **retries with the same `PAYMENT-SIGNATURE`**. Never sign a new
   payment for the same purchase.
4. The paywall calls `/settle` again; the ledger returns the stored result; the content is delivered **once**.
5. Any later reuse of the header gets 402 "This payment has already been used for an earlier request." A merchant
   process with no memory of the payment is still protected, because `/verify` reports the nonce or leaf as used.

`fetchWithPayment` in `@quartermaster/x402-aevum` (and `payX402` in the SDK) does steps 3–4 for you
(`pendingRetries`, `pendingDelayMs`).

## Limits
| Limit | Value |
|---|---|
| Rate | 600 payment requests per minute overall, 60 per payer (`QM_RATE_GLOBAL_PER_MIN`, `QM_RATE_PAYER_PER_MIN`) |
| Delegation chain | at most 8 links |
| Settle gas cap | 300k (eip3009), 1.5M (erc7710) |
| Request headers | An `erc7710` `PAYMENT-SIGNATURE` is ~2.9 KB per link (~14 KB at 3 links, ~32 KB at 8). The edge and our vendors accept 64 KB; Node's default is 16 KB, so raise it on your own paywall (`serverOptions: { maxHeaderSize: 65536 }`) |
| Counterfactual payers | ERC-6492 signatures aren't supported (deploy the account first) |

## Configuration
To run your own (see [`packages/x402-aevum/README.md`](../../packages/x402-aevum/README.md#running-the-facilitator-servicesfacilitator)):

| Env | Default | Meaning |
|---|---|---|
| `QM_RPC_URL` | `https://rpc-test.qday.info` | HTTPS JSON-RPC (chain id read at startup) |
| `QM_HOST` / `PORT` | `127.0.0.1` / `8402` | Listen address (`0.0.0.0` in containers) |
| `QM_FACILITATOR_DB` | `services/facilitator/data/facilitator.sqlite` | Idempotency ledger. **Never delete it while settlements are pending** |
| `QM_DEPLOYMENTS_FILE` | `deployments/44005.json` | DelegationManager allowlist and enforcer addresses |
| `QM_RELAYER_KEYSTORE`, `QM_RELAYER_PASSWORD_FILE` | none | Relayer key as an encrypted V3 keystore, decrypted in-process |
| `FACILITATOR_DEV_PRIVATE_KEY` | none | Refused unless the chain is a local one (440050 or 31337) |
| `QM_RECEIPT_TIMEOUT_MS` | `20000` | Wait before `settlement_pending` |
| `QM_RECONCILE_INTERVAL_MS` | `15000` | Reconciliation loop |
| `QM_RATE_GLOBAL_PER_MIN` / `QM_RATE_PAYER_PER_MIN` | `600` / `60` | Token-bucket limits |
| `QM_RPC_BATCH` | `true` | JSON-RPC batching |
| `QM_CORS_ORIGINS` | `*` | Origins allowed to call `/verify` from a browser |

The relayer needs tQDAY: about 0.00063 tQDAY per 3-link settlement at 1 gwei ([DEPLOY §6](../DEPLOY.md#6-gas-and-token-top-ups)).
