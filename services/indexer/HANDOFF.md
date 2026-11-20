# Handoff: indexer + receipts (complete, 2026-11-20)

Both services are built, tested and smoke-run on plain Node against Aevum. Nothing is committed.

## Run

Both services need Node ≥ 22.18, which strips the TypeScript types natively; no tsx or build step is needed.

```bash
# 1. indexer: backfills from deployments/44005.json "block", then follows the head. API on :4400
QM_INDEXER_WATCH="treasury:acme:0xC19314F353a846E5E3332c69B596CC7731295A68" \
  pnpm --filter @quartermaster/indexer start

# 2. receipts: reads the indexer API, signs with the keystore. API on :4200
QM_RECEIPTS_KEYSTORE=.secrets/keystores/qm-receipts QM_RECEIPTS_PASSWORD_FILE=<password file> \
QM_RECEIPTS_ADMIN_TOKEN=<≥24 chars> pnpm --filter @quartermaster/receipts start
```

### Tests
- Unit tests: `pnpm --filter @quartermaster/indexer exec vitest run`. Do the same with `@quartermaster/receipts`.
- Live tests (read-only Aevum): put `QM_LIVE=1` in front and add `--silent=false` to see the measurements.
- Typecheck: `pnpm --filter <pkg> typecheck`.

### Indexer environment
| Variable | Default | Notes |
|---|---|---|
| `QM_CHAIN_ID` | 44005 | |
| `QM_RPC_URL` | | |
| `QM_RPC_TIMEOUT_MS` | 20000 | |
| `QM_DEPLOYMENTS` | | |
| `QM_INDEXER_DB` | `services/indexer/data/indexer-<chain>.sqlite` | gitignored |
| `QM_INDEXER_START_BLOCK` | deployment block | |
| `QM_INDEXER_CONFIRMATIONS` | 1 | |
| `QM_INDEXER_REORG_WINDOW` | 64 | |
| `QM_INDEXER_DEEP_CHECK_EVERY` | 30 | |
| `QM_INDEXER_POLL_MS` | 1000 | |
| `QM_INDEXER_LOG_CHUNK` | 1000 | must be ≤ 1000 |
| `QM_INDEXER_MAX_BLOCKS_PER_TICK` | 10000 | |
| `QM_INDEXER_WATCH` | | `role:label:0x…`, comma-separated |
| `QM_INDEXER_TOKENS` | | |
| `QM_INDEXER_DISCOVER` | 1 | |
| `QM_INDEXER_PORT` | 4400 | |
| `QM_INDEXER_HOST` | 127.0.0.1 | |

### Receipts environment
| Variable | Default | Notes |
|---|---|---|
| `QM_CHAIN_ID` | | |
| `QM_RPC_URL` | | |
| `QM_RPC_TIMEOUT_MS` | | |
| `QM_INDEXER_URL` | `http://127.0.0.1:4400` | |
| `QM_RECEIPTS_DB` | | |
| `QM_RECEIPTS_PORT` | 4200 | |
| `QM_RECEIPTS_HOST` | | |
| `QM_RECEIPTS_KEYSTORE` | | |
| `QM_RECEIPTS_PASSWORD_FILE` | | |
| `QM_RECEIPTS_ADMIN_TOKEN` | | |
| `QM_RECEIPTS_{INGEST,FINALITY,WEBHOOK}_POLL_MS` | 2000 / 15000 / 1000 | |

On 440050 and 31337 the receipts signer uses a key generated per process (no key in source), and the admin routes are open.

## Files

### `services/indexer`
| File | Contents |
|---|---|
| `src/chains.ts` | Chain facts, mirroring the kit. A test checks that they match `@aevum-kit/aevum`. |
| `src/abi.ts` | Event ABIs and topics. |
| `src/delegation.ts` | EncoderLib hash mirror and caveat-terms decoders. |
| `src/config.ts` | Env config and the deployments loader. |
| `src/types.ts` | Raw chain types, the `ChainSource` interface and row types. |
| `src/decode.ts` | Pure receipts → rows: lineage, batch-redemption pairing, EIP-3009. |
| `src/db.ts` | SQLite schema, `writeChunk` in one transaction, `rollback`. |
| `src/rpc.ts` | viem HTTPS source with JSON-RPC batching, `withRetry`, jittered `backoffDelay`, `chunkRanges` ≤ 1000. |
| `src/indexer.ts` | The poller: continuity check, receipt/log blockHash checks, a periodic deep check, rollback, auto-discovery, lag stats. |
| `src/api.ts` | Fetch-style read API, served over `node:http` by `src/server.ts`. |
| `src/main.ts` | Entry point. |
| `src/index.ts` | Exports. |
| `test/{fixtures,fakechain,decode.test,indexer.test,api.test,live.test}.ts` | Tests and their fixtures. |

### `services/receipts`
| File | Contents |
|---|---|
| `src/keystore.ts` | V3 keystore with scrypt/pbkdf2, aes-128-ctr and a keccak MAC. |
| `src/signer.ts` | Loads the receipts signing key. |
| `src/stages.ts` | The ladder, plain-language text and measured timings. |
| `src/eip712.ts` | EIP-712 receipt types and signing. |
| `src/finality.ts` | Batched `zkevm_*` client and the pure `applySnapshot`. |
| `src/hmac.ts` | `x-qday-signature` signing and verification. |
| `src/csv.ts` | RFC 4180 CSV with a formula-injection guard. |
| `src/schema.ts`, `src/store.ts` | SQLite schema and data access. |
| `src/source.ts` | Indexer HTTP client with zod validation. |
| `src/webhooks.ts` | Dispatcher with backoff and dead letters. |
| `src/service.ts` | Ingest, finality and webhook loops, plus status reports. |
| `src/api.ts` | Hono API. |
| `src/config.ts`, `src/main.ts`, `src/index.ts` | Config, entry point, exports. |
| `test/{helpers,crypto.test,finality-csv.test,service.test,api.test,live.test}.ts` | Tests and their helpers. |

In both packages, `tsconfig.json` adds `allowImportingTsExtensions`, `verbatimModuleSyntax` and `erasableSyntaxOnly`, and includes `test/`. `package.json` changes are limited to the `start`/`test`/`typecheck` scripts. `.gitignore` covers `data/`.

## Schemas

### Indexer SQLite
- **`payments`**: AUTOINCREMENT `id` (the API cursor) and UNIQUE(tx_hash, log_index of the token Transfer). Columns:
  - kind: erc7710 or eip3009
  - realm (root_delegator), leaf_delegator (the agent), leaf_delegate, redeemer, tx_from
  - chain_json (leaf→root) and depth
  - purpose, asset, payee, amount, nonce
  - block, hash, timestamp
- **`payment_links`**: (payment_id, position, delegation_hash).
- **`links`**: each delegation with its decoded caveats.
- **`spends`**: IncreasedSpentMap, TransferredInPeriod and IncreasedCount events.
- **`revocations`**, **`breaker_events`**.
- **`userops`**: includes the revert reason.
- **`transfers`**, **`authorizations`**.
- **`events`**: generic, with JSON args.
- **`cursor`**, **`blocks`**: the reorg window.
- **`watched`**, **`reorgs`**, **`meta`**.

### Indexer API (all GET)
- `/health`: returns 503 with a plain reason when no poll has succeeded recently.
- `/payments`: query params `afterId`, `limit`, `realm`, `agent`, `payee`, `delegation`, `kind`, `txHash`, `fromBlock`, `toBlock`.
- `/budget/:hash`: the cap from the terms, the on-chain spent counter, remaining, period, calls, expiry, revoked/tripped, children, and payments through the link.
- `/events`, `/revocations`, `/breaker`, `/userops`, `/transfers`, `/watched`.

### Receipts SQLite
- **`receipts`**:
  - id = keccak(chainId, txHash, logIndex)
  - status: sequenced, virtual, verified or orphaned
  - batch_number, signature, signer, issued_at
  - signed_at, submitted_at, sequenced_at, virtual_at, verified_at, orphaned_at (unix ms as observed)
- **`payment_status`**: the off-chain signed/submitted/failed reports from the facilitator, keyed by tx hash or EIP-3009 nonce.
- **`webhooks`**, **`deliveries`** (`dlv_<uuid>`, UNIQUE(webhook_id, event_key)), **`dead_letters`**.

### EIP-712 receipt
- Domain: `{name: "Quartermaster Receipts", version: "1", chainId}`.
- Type: `Receipt(bytes32[] authorityChain, address payer, address agent, address payee, uint256 amount, address asset, bytes32 purpose, bytes32 requestHash, bytes32 txHash, uint32 logIndex, uint64 blockNumber, uint64 batchNumber, uint8 finalityStage, uint64 blockTimestamp, uint64 issuedAt)`.
- `finalityStage`: 3 = sequenced, 4 = virtual, 5 = verified.
- The receipt is re-signed on every stage or batch change.

### Status ladder
- signed → submitted: off-chain, from `POST /status`.
- sequenced → virtual → verified: from `zkevm_*`.
- Off the ladder: failed and orphaned.
- Typical times after the block: virtual about 1,800 s, verified about 4,800 s (`stages.ts`).

### Webhooks
- `x-qday-signature: t=<unix>,v1=hex(HMAC-SHA256(secret, "<t>.<raw body>"))`, plus `x-qday-delivery-id` and `x-qday-event`.
- Receivers should allow a 300 s tolerance.
- Events: `receipt.created`, `receipt.stage_changed`, `receipt.orphaned`, `payment.status`.
- Retries back off at 2 s × 2ⁿ with jitter, capped at 10 min. After 8 attempts the delivery goes to dead letters.

### Receipts API
- Public: `GET /health`, `/receipts`, `/receipts/:id`, `/receipts/:id/verify`, `/export.csv`, `/export.json`.
- Admin (Bearer token): `POST /webhooks` (returns the secret once), `GET /webhooks`, `DELETE /webhooks/:id`, `GET /webhooks/dead-letters`, `POST /status`.

## Test results (2026-11-20)
| Suite | Result |
|---|---|
| Indexer unit (decode 11, fake-chain 9, API 6) | **26 pass** |
| Indexer live (`QM_LIVE=1`) | **2 pass** |
| Receipts unit (crypto 10, finality+zkevm client+CSV 8, service+webhooks 8, API 6) | **32 pass** |
| Receipts live (`QM_LIVE=1`) | **1 pass** |
| Typecheck, both packages | clean |

## Measured on Aevum
- **Indexer backfill:** the G1 range 3606241–3606600 took 5.2 s (4 `eth_getLogs` calls). The G1 story was rebuilt in full: PAY1 (0.01) and PAY2 (0.005) with 3-link lineage, the root revocation, the Research link trip, and 3 treasury UserOps. The reverted attempts blocked1–3 correctly leave no rows.
- **Indexer head lag** (30 s follow, confirmations=1): p50 **3.57 s**, p95 **4.21 s**, 0 reorgs.
- **Time to finality for the G1 txs** (observed every 20 s on 2026-11-19): virtual after 1,698–2,011 s, **verified after 4,707–4,849 s**.
- **Lag at 08:35 UTC today:** virtual trails by 186 batches (newest virtual batch 1,882 s old), verified by 493 batches (4,990 s old).
- **Live receipts e2e:** both G1 receipts came back **verified** (batches 545530 and 545544) with valid signatures.
- **Smoke run:** both services started with `node src/main.ts` and `/health` returned 200 on both. The receipts run used a throwaway scratchpad keystore, not `.secrets`.

## Open questions and issues
1. **Today's RPC outage.** Around 09:00 UTC the RPC took 3–15 s per call, with timeouts. The first live run failed with "HTTP request failed after 4 attempts", and the loop's backoff handled it. `QM_RPC_TIMEOUT_MS` now tunes the timeout. Worth asking QDay about RPC SLOs.
2. **No on-chain trace of refusals.** Reverted redemptions emit no logs, so the indexer can't show the facilitator's refusals. The facilitator should report them with `POST /status {status: "failed", error}`.
3. **Watch-list gap.** Transfers into a treasury before it is watched are missed. List treasuries in `QM_INDEXER_WATCH`; auto-discovery only starts after a treasury's first redemption.
4. **`requestHash` needs the facilitator.** It is only set when the facilitator calls `POST /status` with `resource` or `requestHash`, before or after settle. Facilitator owners need to wire this in.
5. **Webhook signing format.** The `x-qday-signature` format (`t=…,v1=…` over `"<t>.<body>"`) is our choice. Confirm it with QDay when their SDK ships.
6. **Cross-package test import.** The receipts live test imports the indexer by relative path (`../../indexer/src`), and receipts' typecheck covers those files. If that's unwanted, add `@quartermaster/indexer` as a devDependency (needs a pnpm install).
7. **Demo.** Show "sequenced" live on a fresh payment. Show "verified" on G1 PAY1/PAY2, which are already verified.
