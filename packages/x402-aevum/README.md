# @quartermaster/x402-aevum

x402 **v2** `exact` payments on QDay Aevum (`eip155:44005`) in tUSD8, through two transfer methods:

- **`eip3009`:** `transferWithAuthorization`, for EOA payers and **ERC-1271** smart-account payers (Kernel v3.1). Always settled through the **bytes-signature** overload.
- **`erc7710`:** a MetaMask Delegation Framework chain (treasury → agent → sub-agent → single-use leaf to the facilitator), redeemed with `redeemDelegations` on our `KernelDelegationManager`.

The package holds typed models and headers, the facilitator core with its idempotency ledger and nonce queue, the client payment builders, and a Hono paywall. The HTTP service and key custody live in `services/facilitator`.

## Quick start

```ts
// seller
import { paywall } from "@quartermaster/x402-aevum";
app.use("/report", paywall({ price: "0.01", payTo: "0xMerchant…", description: "Q4 report", facilitatorUrl: "https://facilitator…" }));

// buyer (an agent): payment parameters come only from the seller's typed PaymentRequired
import { fetchWithPayment, selectRequirement, createEip3009Payment } from "@quartermaster/x402-aevum";
const { response, settlement } = await fetchWithPayment(url, {}, {
  pay: async (pr) => createEip3009Payment({ signer: { kind: "eoa", account }, requirements: selectRequirement(pr)!, resource: pr.resource }),
});
```

For an erc7710 payment from a delegated budget, use:

```ts
createErc7710Payment({ requirements, parentChain: [mid, root], leafSigner, deployment, payeeProof })
```

The result is `{ payment, leaf, purpose }`. The leaf has the same caveats as `G1.s.sol` `_leafFor`:

- `ERC20TransferAmount(price)`
- `Redeemer(facilitator)`
- `LimitedCalls(1)`
- `PurposeTag(invoice)`
- `CircuitBreaker(realm)`

## Public API

| Module | Exports |
|---|---|
| `schemas` | zod schemas and types: `PaymentRequired`, `PaymentRequirements`, `PaymentPayload`, `Eip3009Payload`, `Erc7710Payload`, `VerifyRequest`, `VerifyResponse`, `SettleResponse`, `SupportedResponse`, `SettlementStatus` |
| `headers` | `encode/decodePaymentRequired`, `…PaymentSignature`, `…PaymentResponse` (base64 JSON; also accepts url-safe base64) |
| `caip2` | `toEip155`, `chainIdFromCaip2`, `parseCaip2`, `caip2Matches` |
| `constants` | `TUSD8` (6 decimals, EIP-712 `tUSD8`/`"2"`), header names, chain ids, DelegationManager constants |
| `errors` | `REASONS` (spec §9 codes plus ours, in plain language), `X402Error`, `translateRevert` |
| `eip3009`, `kernel` | typed data and digest, `randomNonce`, `signAsKernelV31` (0x00 ‖ ECDSA over Kernel's wrapped hash) |
| `delegation` | `Delegation`, `encode/decodePermissionContext`, `delegationHash` (matches on-chain `getDelegationHash`), `signDelegationEoa/Kernel`, `caveats.*` for our deployed enforcers, `caveatArgs`, `withCaveatArgs`, `payeeMerkleTree`, `parseDeployment` |
| `client`, `fetch` | `createEip3009Payment`, `createErc7710Payment`, `selectRequirement`, `fetchWithPayment` (retries the same header while settlement is pending) |
| `middleware` | `paywall(opts)`, `MemoryDeliveryStore` / `DeliveryStore`, `toAtomic` |
| `facilitator` | `Facilitator`: `supported()`, `verify()`, `settle()`, `getSettlement()`, `reconcile()`, `reconcilePending()` |
| `ledger`, `nonceQueue`, `retry`, `rateLimit`, `finality`, `keys` | `Ledger` (node:sqlite), `NonceQueue`, `withBackoff`, `PaymentRateLimiter`, `zkevmFinality`, `paymentKey` |

## How it behaves

### Verify (read-only)

1. Static checks on the payload against the requirements: scheme `exact`, network, method, amount, payTo, asset, and whether the payload agrees with what the seller asked for.
2. **eip3009** checks:
   - `authorization.to == payTo` and `value == amount`.
   - `validAfter <= now`, and `validBefore > now + 6 s`.
   - `authorizationState` is false.
   - The payer's balance covers the amount.
   - The signature recovers to the payer for an EOA, or `isValidSignature(digest)` returns the magic value when the payer has code.
   - An `eth_call` simulation of the settle tx from the relayer passes.
3. **erc7710** checks:
   - The DelegationManager is on the allowlist.
   - The permission context decodes as `Delegation[]`, leaf first.
   - The chain is **not empty** (an empty chain would spend the relayer's own funds) and at most 8 links.
   - The leaf delegate is the relayer (or ANY_DELEGATE).
   - The root has `ROOT_AUTHORITY` and its delegator equals `payload.delegator`.
   - The links connect.
   - The single-use leaf is unspent (LimitedCalls count), and the delegator's balance covers the amount.
   - `redeemDelegations([ctx],[0x00…],[transfer(payTo, amount)])` simulates cleanly from the relayer. The facilitator **builds that execution itself**, so only `asset.transfer(payTo, amount)` can ever be redeemed.
   - A revert comes back as a plain-language reason, for example "isn't on the verified payee list", "has been revoked", "would exceed a spending cap", or "a guardian has frozen this branch".

### Settle

1. `received → verified`: the verify checks above run again.
2. `eth_estimateGas` sizes the tx. Anything above the cap (300k for eip3009, 1.5M for erc7710) is refused as a possible trap-door delegation manager.
3. The tx is signed as a **legacy** tx by the single-flight queue, saved to the ledger (`submitted`, with the raw tx), and only then broadcast.
4. On the receipt (`sequenced`), the facilitator checks that it contains `Transfer(payer → payTo, amount)`, then marks the row `settled`.
5. If no receipt arrives within the timeout, the answer is `settlement_pending` with the tx hash.

### Idempotency

The ledger key is `eip3009:<payer>:<nonce>` (the EIP-3009 nonce is the key) or `erc7710:<leafHash>`.

- A second settle of the same key returns the stored result with `replayed: true` and **never sends a second tx**. This also holds for concurrent calls.
- A row that was submitted is reconciled before anything else, in this order:
  1. The receipt.
  2. Whether the tx is still in the pool.
  3. Whether the authorization is consumed on chain. If someone else's tx consumed it, that tx is accepted only if it paid payTo exactly, and the row is marked `settledBy: "other"`.
  4. Whether the relayer nonce was taken by another tx. If so, the row fails safely and a later settle may try again.
  5. Otherwise the **identical** raw tx is broadcast again.
- The service runs this reconciliation on a timer (`reconcilePending`).

### Pending (lead's decision)

1. The merchant answers 402 with `PAYMENT-RESPONSE` = `{ success:false, errorReason:"settlement_pending", status:"pending", txHash, settlementId, transaction, network }`. The JSON body adds a `poll` URL.
2. The client polls `GET /settlements/:id` and retries with the **same** `PAYMENT-SIGNATURE`.
3. The paywall remembers the payment as pending and calls `/settle`, which returns the ledger's stored result, then delivers once.
4. Any later reuse of the header gets 402 "already been used" (replay rejected).
5. A different merchant process that has no record of the payment is still protected, because the facilitator's `/verify` reports the nonce or leaf as used.

### Status

`GET /settlements/:id` reports `status`: signed → submitted → sequenced → verified (verified = ZK-proven batch, via `zkevm_*`; null on anvil), or failed. It also returns the event history and an explorer link.

### Paywall

> **Header size.** An `erc7710` `PAYMENT-SIGNATURE` carries the whole delegation chain and grows about 2.9 KB per
> link: 3 links ≈ 14 KB, 4 ≈ 17 KB, 8 (the facilitator's maximum) ≈ 32 KB. Node's default 16 KB header limit drops
> 4-link payments, so run the merchant with a bigger limit, e.g. `serve({ fetch, serverOptions: { maxHeaderSize: 65536 } })`
> or `node --max-http-header-size=65536`, and check any proxy in front of it.

- `OPTIONS` passes through without payment.
- A response with status 400 or above from the handler is never charged.
- The paywall exposes `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` for CORS.
- It refuses a header that is already being processed by a concurrent request.

## Wire choices where the spec is silent

- **Where to advertise the erc7710 redeemer.** `/supported` `kinds[].extra` = `{ assetTransferMethods, assets, delegationManagers, delegate }`. The paywall copies `delegationManager` and `delegate` into `accepts[].extra` so a client can build the leaf.
- **Allowlisting the DelegationManager.** We deviate from the spec's "no trusted list needed": a fake manager could report success without paying while the facilitator pays the gas.
- **Error codes.** erc7710 has none in the spec, so we added `invalid_exact_evm_payload_delegation`, `…_delegation_used`, `…_delegation_manager`, `…_gas`, `…_nonce_used` and `…_asset_mismatch`, plus `payment_in_progress`, `rate_limited` and `relayer_unavailable`.
- **Extra settle fields.** `SettleResponse` carries `status`, `txHash` and `settlementId`, and `extensions.quartermaster = { settlementId, status, replayed, explorerUrl }`.
- **eip3009 validity window.** There's no upper bound tied to `maxTimeoutSeconds`. Counterfactual (ERC-6492) payers aren't supported.

## Running the facilitator (`services/facilitator`)

```bash
# local fork, public anvil key #9 as relayer (plaintext keys are refused unless the chain id is 440050 or 31337)
QM_RPC_URL=http://127.0.0.1:8562 FACILITATOR_DEV_PRIVATE_KEY=0x2a87…09c6 pnpm --filter @quartermaster/facilitator start

# Aevum: encrypted V3 keystore, decrypted in-process (scrypt or pbkdf2, keccak MAC, aes-128-ctr)
QM_RELAYER_KEYSTORE=.secrets/keystores/qm-relayer QM_RELAYER_PASSWORD_FILE=<path> pnpm --filter @quartermaster/facilitator start
```

| Env | Default | Meaning |
|---|---|---|
| `QM_RPC_URL` | `https://rpc-test.qday.info` | HTTPS JSON-RPC (chain id read at startup) |
| `QM_HOST` / `PORT` | `127.0.0.1` / `8402` | listen address |
| `QM_FACILITATOR_DB` | `services/facilitator/data/facilitator.sqlite` | idempotency ledger (git-ignored) |
| `QM_DEPLOYMENTS_FILE` | `deployments/44005.json` | DelegationManager and enforcer addresses (accepted on the 440050 fork too) |
| `QM_RELAYER_KEYSTORE` / `QM_RELAYER_PASSWORD_FILE` | none | relayer key (paths only; contents never logged) |
| `FACILITATOR_DEV_PRIVATE_KEY` | none | local chains only |
| `QM_RECEIPT_TIMEOUT_MS` | `20000` | wait before answering `settlement_pending` |
| `QM_RECONCILE_INTERVAL_MS` | `15000` | `settlement_pending` reconciliation loop |
| `QM_RATE_GLOBAL_PER_MIN` / `QM_RATE_PAYER_PER_MIN` | `600` / `60` | token-bucket rate limits |
| `QM_RPC_BATCH` | `true` | JSON-RPC batching (concurrent reads in one round trip) |

### Routes

| Route | Purpose |
|---|---|
| `GET /supported` | the kinds this facilitator settles, and its signer |
| `POST /verify` | x402 v2 §7.1 |
| `POST /settle` | x402 v2 §7.2 |
| `GET /settlements/:id` | status, transaction, explorer link, event history |
| `GET /health` | relayer gas, chain head, queue depth, pending count |

### Key handling

Only `RelayerSigner` (`signer.ts`) holds the key. It exposes `address` and `signTransaction`, it is frozen, and it overrides `toJSON` and `inspect` so the key can't be printed. Decryption buffers are zeroed.

The decrypted key passes through an immutable JS string for viem's local account, so it can't be zeroed in memory. A KMS adapter would avoid that.

## Tests

```bash
pnpm --filter @quartermaster/x402-aevum exec vitest run test/unit   # no chain needed
anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050 --port 8562 --silent &
FORK_RPC=http://127.0.0.1:8562 pnpm --filter @quartermaster/x402-aevum exec vitest run
```

Fork tests skip when the fork isn't reachable. They never touch chain 44005: every cheat checks for chain 440050.
