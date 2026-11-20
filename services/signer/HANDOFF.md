# Handoff: signer and watchtower (complete, 2026-11-20)

This covers both `services/signer` and `services/watchtower`. Nothing is committed or pushed. Nothing went to Aevum; every broadcast was on the disposable fork (stack 12, now stopped).

## Status
- **Done:** both packages, plus the fork end-to-end test.
- **Checks:**
  - Typecheck is clean for signer, watchtower, sdk and agents.
  - Signer tests pass: **41/41**.
  - Watchtower tests pass: **14/14** (11 unit, 3 fork). The fork suite was run twice and is repeatable, because Research gets a fresh key each run.
  - gitleaks found no leaks in either directory.
- **Install:** `pnpm install --offline` ran from the root. It added these two workspace importers to `pnpm-lock.yaml`, and no new npm dependencies.
- **Other changes in the working tree are not mine:** `packages/mcp/*`.
- **Applied the decision on the open question:**
  - `GET /alerts`, `GET /alerts/:id` and `GET /events` need the admin token (`source: "*"`). A source-scoped reporter token gets 403.
  - `GET /health` is public and shows only `ok`, the rule, `guardianConfigured` and the chainId. There are no addresses in it, and a unit test asserts that.

## Signer (`services/signer`)

### Vault (`src/vault.ts`)
- File: `vault/agents.vault.json`. It is git-ignored by the root `vault/` and `*.vault.json` rules and by `services/signer/.gitignore`.
- **Master key (KEK):** scrypt over the first line of the master password file (N=2^17 by default), with the salt stored in the file.
- **Per-agent data key:** random. It is wrapped with AES-256-GCM under the KEK, with aad `qm-vault:v1:dk:<name>:<address>`.
- **Private key:** sealed with AES-256-GCM under the data key, with aad `qm-vault:v1:key:<name>:<address>`.
- **Integrity:** a check blob tells a wrong password apart from tampering. The decrypted key must derive to the recorded address. Writes are atomic (temp file + rename) with mode 0600.
- **API:** `generate`, `importKeystore(name, keystorePath, passwordPath)` (V3, using the facilitator package's `decryptKeystore`), `withAccount(name, fn)` (decrypts per call and zeroes the buffers), `list`, `remove`, `setKernelOwner`, `close`.
- **CLI (`src/cli.ts`):** `pnpm --filter @quartermaster/signer vault <cmd>` with:
  - `init` and `list`
  - `generate <n> [--kernel-owner]`
  - `import <n> --qm qm-agent-growth` (resolves `.secrets/keystores/<qm>` and `.secrets/<qm>.pw` by path, inside the process)
  - `remove`, `kernel-owner <n> on|off`
  - `token <out-file>`
  - It prints names and addresses only.

### Policy (`src/policy.ts`)
- **Domain:** the request must be Delegation typed data under our DelegationManager domain (name, version, chainId, verifyingContract). The signer rebuilds the typed data itself and never signs the client's `types`.
- **Checks, in order. Each refusal has a code and a plain-language reason:**

| Code | Refused when |
|---|---|
| `not-delegator` | The delegator isn't the agent. |
| `root-grant` | The agent tries to sign a root grant. |
| `unknown-caveat` | A caveat enforcer isn't one of our deployed enforcers. |
| `unknown-parent` | The parent isn't known. The parent chain is resolved from the signer's store, with a maximum depth of 8. |
| `not-parent-delegate` | The parent wasn't granted to this agent. |
| `breaker-dropped` | The circuit-breaker caveat is missing. |
| `breaker-realm-mismatch` | The breaker points at a different realm. |
| `payee-dropped` | No link in the chain has a VerifiedPayee caveat. |
| `no-cap` | There's no cap. |
| `wrong-token` | The cap isn't on tUSD8. |
| `over-parent-cap` | The cap exceeds the smallest ancestor cap. |
| `no-expiry` | A redelegation has no expiry. |
| `already-expired` | The expiry is in the past. |
| `outlives-parent` | The expiry is later than the chain's. |
| `over-parent-period` | The rate limit is looser than the parent's. |
| `over-payment-limit` | A payment leaf (a Redeemer caveat, or a delegate that is a known facilitator) is above the per-payment limit. |
| `redelegation-not-allowed` | The agent's policy forbids redelegation. |
| `over-redelegation-limit` | A redelegation's cap is above the agent's limit. |
| `budget-blocked` | The SDK's `getBudget` says not spendable: revoked, expired, tripped, quarantined or used up. |
| `over-budget` | The cap is more than the budget left. |
| `budget-unavailable` | The RPC failed. The signer fails closed, and this is reported as kind `error`. |

- The server adds `rate-limited` (a per-agent token bucket) and `not-kernel-owner`.
- **Per-agent policy:** `perPaymentLimit`, `allowRedelegation`, `maxRedelegationCap`, `ratePerMinute`, `burst`. The default is 2 tUSD8 per payment, 30 per minute, burst 10. Override it per agent with `QM_SIGNER_POLICIES_FILE`, JSON shaped like `{"research":{"perPaymentLimit":"50000"}}`.

### API (`src/app.ts`)
- Hono on loopback. The host must be 127.0.0.1, ::1 or localhost. The default port is **7410**.
- Every route except `/health` needs a bearer token of at least 24 characters, compared with sha256 and timingSafeEqual. A token can be scoped to some agents.
- Routes:
  - `GET /health`
  - `GET /agents`
  - `GET /agents/:a`
  - `GET /agents/:a/grants`
  - `POST /agents/:a/sign-delegation {typedData}` returns `{signature, delegationHash, kind, realm}`, or **403** `{refused, code, reason, delegationHash, realm}`
  - `POST /agents/:a/sign-hash {hash}` (Kernel owners only)
  - `POST /delegations {delegation}`: the signature is checked on chain, by ECDSA for EOAs or ERC-1271 for the Kernel
  - `GET /delegations/:hash`
  - `GET /audit?agent=`
- **State:** SQLite at `services/signer/data/signer-<chain>.sqlite` holds known delegations (registered ones plus everything it signed) and an audit log.
- **Reporting:** every refusal is reported to the watchtower by `src/reporter.ts`. Reports are fire-and-forget with an in-memory retry queue.

### Client (`src/client.ts`)
- `remoteSigner(url, token, agent)` is async because it fetches the address. It returns a `RemoteSigner`, the SDK's `DelegateSigner` plus `registerDelegation` and `grants()`.
- A refusal throws `SignerRefusal {code, reason, delegationHash, realm}`. Transport or HTTP errors throw `SignerUnavailable`.
- Tested with the SDK's `redelegate()`, `createErc7710Payment()` and `signDelegationKernel()`, all through real loopback HTTP.

### Run
```bash
export QM_SIGNER_MASTER_PASSWORD_FILE=<path> QM_SIGNER_TOKEN_FILE=<path>     # create the token: vault token <path>
pnpm --filter @quartermaster/signer vault import growth --qm qm-agent-growth
pnpm --filter @quartermaster/signer vault import research --qm qm-agent-research
QM_RPC_URL=… QM_FACILITATOR_URL=… QM_WATCHTOWER_URL=http://127.0.0.1:7420 QM_WATCHTOWER_TOKEN_FILE=<path> \
  pnpm --filter @quartermaster/signer start
```

Other environment variables:
- `QM_SIGNER_PORT`
- `QM_SIGNER_VAULT_DIR`
- `QM_SIGNER_DB`
- `QM_SIGNER_TOKENS_FILE`: `[{token, agents:"*"|[…]}]`
- `QM_SIGNER_REDEEMERS`: comma-separated
- `QM_DEPLOYMENTS_FILE`

## Watchtower (`services/watchtower`)

### Modules
- **`src/events.ts`:** normalises reports to `{agent, delegationHash, realm, reason, code, source, kind, at}`.
  - A facilitator can send its raw failure plus `paymentPayload`. The agent, leaf hash and realm are then decoded from the permission context.
  - Transient failures (timeouts, pending, RPC) are `kind: "error"`. They are recorded but never counted.
- **`src/rules.ts`:** `DenialWindow`, a sliding window per (realm, agent), or per (realm, delegationHash) when no agent is known.
  - It trips once per subject.
  - `untrip` runs after a failed tx, so the next denial retries. `reset` runs on release.
  - Times come from the watchtower's clock.
- **`src/guardian.ts`:**
  - Sends legacy txs through the SDK's `breakerCalls`, one at a time.
  - Before sending, it checks `isGuardian` and that the agent isn't already quarantined.
  - Status goes signed → submitted → sequenced, then verified via `followFinality` with zkevm.
  - **It refuses chain 44005 unless `QM_WATCHTOWER_LIVE=1`.**
- **`src/alerts.ts`:** stores alerts and events in SQLite. Webhooks use the receipts service's format: `x-qday-signature: t=…,v1=HMAC-SHA256(secret,"t.body")`, plus `x-qday-delivery-id` and `x-qday-event` (`watchtower.alert` or `watchtower.alert_updated`), with 4 tries and backoff.
- **`src/watchtower.ts`:**
  - The `Watchtower.ingest` orchestrator.
  - `applyChainEvent` and `pollIndexerOnce` read the indexer's `/breaker`. Someone else's quarantine becomes an "observed" alert with no tx, and `AgentReleased` re-arms the rule.
- **API (`src/app.ts`), default port 7420:**
  - `GET /health`: public, liveness only
  - `POST /events`: bearer auth; a token can be scoped to one source
  - `GET /alerts?realm&agent`: admin token only; the console proxies it server-side
  - `GET /alerts/:id`: admin token
  - `GET /events?agent`: admin token

### Run
```bash
QM_RPC_URL=… QM_GUARDIAN_QM=qm-guardian QM_WATCHTOWER_TOKEN_FILE=<path> \
QM_WATCHTOWER_REALMS=0xC19314F353a846E5E3332c69B596CC7731295A68 QM_WATCHTOWER_THRESHOLD=3 QM_WATCHTOWER_WINDOW_S=600 \
  pnpm --filter @quartermaster/watchtower start
```

Optional environment variables:
- `QM_WATCHTOWER_WEBHOOK_URL` and `QM_WATCHTOWER_WEBHOOK_SECRET_FILE`
- `QM_INDEXER_URL`
- `QM_WATCHTOWER_ACTION=trip-delegation`
- `QM_GUARDIAN_KEYSTORE` and `QM_GUARDIAN_PASSWORD_FILE`
- `QM_GUARDIAN_DEV_KEY` (forks only)
- `QM_WATCHTOWER_LIVE=1`: Aevum only, and only the lead sets it

## Tests
`pnpm --filter @quartermaster/signer test` and `pnpm --filter @quartermaster/watchtower test`.

**Signer:**
- `vault.test.ts`: round trip; no plaintext in the file or in inspect/JSON output; wrong password; tamper detection (an edited ciphertext, swapped entries, an edited address, a bad tag, an edited header); name checks; errors never carry secrets.
- `policy.test.ts`: every refusal code with its reason.
- `app.test.ts`: auth and scoped tokens; registration signature check; the SDK paths through `remoteSigner`; refusal reported to the watchtower; per-agent overrides; blocked budget; raw-hash signing for owners only; non-delegation typed data refused; rate limit; audit log; reporter retry queue.

**Watchtower `fork.test.ts` (3):** see "Fork end to end" below.

**Watchtower (`unit.test.ts`, 11):** the admin-only read rule and `/health` with no addresses; windowing (threshold, expiry, separate realms, re-arming); facilitator payload decoding; transient errors not counted; auth and source scoping; N denials → one quarantine with tx hash and blockNumber, alert stored, webhook HMAC verified; trip by delegation hash; failure re-arms; foreign realm and alert-only mode send nothing; indexer feed observed and released.

## Fork end to end (`services/watchtower/test/fork.test.ts`)
**Run it:** `bash scripts/fork-stack.sh up 12`, then:
```bash
FORK_RPC=http://127.0.0.1:8572 QM_FACILITATOR_URL=http://127.0.0.1:8412 QM_VENDORS_URL=http://127.0.0.1:4112 \
  pnpm --filter @quartermaster/watchtower exec vitest run test/fork.test.ts
```
It skips with a reason when the fork, the stack or the keystores are missing.

**Setup:**
- It uses the real fork-stack facilitator and vendors, and the Aevum treasury `0xC19314F3…5A68`.
- The guardian is **qm-guardian**, loaded by `loadGuardianKey` from `QM_GUARDIAN_QM=qm-guardian`. The keystore is decrypted by path inside the process and never printed. The test asserts `isGuardian` on the fork.
- A temp vault holds qm-cfo as Kernel owner (imported by path), qm-agent-growth (imported by path) and a fresh Research key.

**Steps:**
1. The CFO grants the root through the SDK's `grantRoot`, which raw-hash signs through the signer, with an ERC-8004 payee policy. The root is registered, and its ERC-1271 signature is checked against the real Kernel.
2. Growth signs mid through the SDK's `redelegate`.
3. Research pays MarketData with the SDK's `payX402` through `remoteSigner`. This settled on the fork: `0x0eae0fd8…2c1b`, 629,781 gas, 4 links.
4. Research holds one more valid leaf, which the facilitator confirms with `/verify` → valid.
5. Research makes 3 over-limit requests (0.05 against its 0.02 limit). The signer refuses each and reports it. The watchtower trips at 3.
6. **qm-guardian `0xb1489730…80F1` sends `quarantineAgent`:**
   - Legacy tx `0x87bf2c99…2201`, **53,046 gas**.
   - The `AgentQuarantined` event is checked, and `isQuarantined` reads true.
   - The alert reaches `sequenced` with the tx hash, and can be read over HTTP with the admin token only.
7. **The next redemption is refused:**
   - The signer refuses new leaves with `budget-blocked` ("…paying agent is quarantined").
   - The facilitator's `/verify` of the held leaf comes back invalid with `CircuitBreakerEnforcer:delegator-quarantined`.
   - A mined `redeemDelegations` from the relayer address (impersonated on anvil) **reverted**: `0x3544b55e…c314`, with eth_call reason `CircuitBreakerEnforcer:delegator-quarantined`.

**Notes:**
- These tx hashes are fork-only, so they have no explorer links.
- The impersonated redemption is a reverted tx from the fork facilitator's relayer, so it uses up one of that relayer's nonces. Restart the stack before reusing it for other tests.

## Threat notes
- **Keys:**
  - Keys exist in plaintext only inside the signer, briefly, during `withAccount`. Buffers are zeroed, but the viem account's hex string can't be zeroed in JS.
  - The KEK stays in memory for the life of the process.
  - Nothing logs or returns key material. The LLM process holds only a URL, a token and an address.
- **Raw-hash signing:** it can sign any digest, so only `kernelOwner` keys may use it, and they are rate-limited and audited. Keep the CFO key out of the agent runtime's tokens: scope tokens per agent.
- **The pre-sign policy is defence in depth.** The chain enforces every caveat at every level regardless. A registered parent needs a valid on-chain signature (ECDSA or ERC-1271).
- **Watchtower trust:** anyone holding a reporter token can get an agent quarantined. That is a DoS risk, and the only effect is a stop that the realm can undo. Mitigations: tokens scoped per source, a realm allowlist, and the `isGuardian` check. A guardian can only stop things, never move funds.
- **Loopback only:** the services have no TLS. Don't expose them.

## For the lead
- **New dependencies:** none. Both packages use only workspace packages plus hono, @hono/node-server, viem and zod, which were already in the lockfile.
- **Wire `remoteSigner` into `services/agents`:** it replaces `castSigner`. The agent runtime must call `registerDelegation(root)` for each agent's grant.
- **Facilitator:** to feed denials, it should POST its verify/settle failures to the watchtower's `/events` as `{source:"facilitator", invalidReason, invalidMessage, paymentPayload}`. That is a change in `services/facilitator`, outside my scope.
- **Running on Aevum needs you:** run `vault import` against the qm-* keys, run the watchtower with `QM_GUARDIAN_QM=qm-guardian` and `QM_WATCHTOWER_LIVE=1`, and confirm qm-guardian is a guardian of `0xC193…5A68` (the README says it is).
- **Gas:** `quarantineAgent` costs about 53k gas on the fork (light). Before you rely on that on Aevum, measure it there on the first live run.
- **Console:** give its server-side proxy the watchtower's admin token (`source: "*"`), and give reporters tokens scoped to their source, using `QM_WATCHTOWER_TOKENS_FILE`.
- **Decided:** alerts and events are admin-only, and `/health` is public with no agent details. This is implemented.

## Addendum 2026-11-21 (gateway agent): narrow transaction signing, `POST /sign-tx`
Operational keys (the guardian, the gateway's ops relayer) send a few specific transactions. A raw-hash signer could sign *any* transaction, so they never get `kernelOwner`. Instead, each key can carry a **tx policy**, and `/sign-tx` signs only what that policy allows. Raw-hash signing stays with Kernel owners (qm-cfo).

- **Route:** `POST /sign-tx {agent, tx: {chainId, nonce, gasPrice, gas, to, value, data}}`. Integers go as decimal strings. It returns `{signedTx, hash}`, a legacy (type-0) EIP-155 tx that viem's `signTransaction` signs inside the vault.
- **Client:** `remoteSigner(...).signTransaction(tx)` returns the serialized tx, ready for `eth_sendRawTransaction`.
- **Checks, in order** (each has a code and a plain reason, is audited as action `sign-tx`, and is reported to the watchtower as `kind: "denied"`, or `"error"` for `bad-request`):
  - `bad-request`
  - `tx-not-legacy`
  - `tx-not-allowed`: the key has no tx policy
  - `wrong-chain`
  - `tx-target-not-allowed`
  - `tx-selector-not-allowed`: this includes empty calldata
  - `tx-value-not-allowed`: the default is 0
  - `tx-gas-too-high`
  - `tx-gas-price-too-high`
  - `rate-limited`: the per-key bucket, shared with the other signing routes
- **Presets (`src/txpolicy.ts`, resolved against deployments):**
  - `guardian`: BreakerRegistry `tripDelegation`, `quarantineAgent` and `tripRealm`. Gas ≤ 300k, ≤ 100 gwei.
  - `ops`: EntryPoint v0.7 `handleOps`, plus EngagementEscrow `fund`, `release` and `refund`. Gas ≤ 2M, ≤ 100 gwei.
- **Config:**
  - `QM_SIGNER_TX_KEYS="guardian:guardian,ops:ops"` (agent:preset).
  - Or in `QM_SIGNER_POLICIES_FILE`: `{"ops": {"tx": "ops"}}` or `{"x": {"tx": {"allow": [{"to": "BreakerRegistry", "selectors": ["tripRealm"]}], "maxGas": "200000", "maxGasPriceGwei": "50", "maxValue": "0"}}}`. `to` takes a deployment name, "EntryPoint" or an address. `selectors` takes known function names or 4-byte hex.
  - A file entry wins per field.
- **Tests:** `test/txsign.test.ts` has 10 tests covering every refusal, the presets, config merging, signature recovery, audit and reports, token scope and rate limit, and that raw-hash is still refused for operational keys. The suite total is **51/51** (the 41 existing still pass), and typecheck is clean.
- **Vault setup for the gateway:**
  - `vault import guardian --qm qm-guardian`: no `--kernel-owner`.
  - `vault generate ops`: no `--kernel-owner`.
  - `vault import cfo --qm qm-cfo --kernel-owner`.
  - `vault generate sandbox`.
  - Run the signer with `QM_SIGNER_TX_KEYS=guardian:guardian,ops:ops`.
