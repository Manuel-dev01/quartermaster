# Signer

The signer is the only process that decrypts agent keys. It listens on loopback, and agents, the gateway and the MCP
server reach it with a bearer token. It signs a delegation only after re-checking it against the chain above it, and it
signs a transaction only if that key's transaction policy allows it. The LLM process never holds a key.

Code: [`services/signer`](../../services/signer). Client: `remoteSigner()` in
[`services/signer/src/client.ts`](../../services/signer/src/client.ts).

## Vault

- **File:** `vault/agents.vault.json`. It's git-ignored and never baked into an image.
- **Master key (KEK):** scrypt over the first line of the master password file (N=2^17 by default), with the salt
  stored in the file.
- **Per-agent data key:** random. It is wrapped with AES-256-GCM under the KEK, with aad `qm-vault:v1:dk:<name>:<address>`.
- **Private key:** sealed with AES-256-GCM under the data key, with aad `qm-vault:v1:key:<name>:<address>`.
- **Integrity:** a check blob tells a wrong password apart from tampering, and each decrypted key must derive to its
  recorded address. Writes are atomic (temp file + rename) with mode 0600.
- **Use:** a key is decrypted per call (`withAccount`), and the buffers are zeroed afterwards.

CLI: `pnpm --filter @quartermaster/signer vault <command>`. It prints names and addresses only.

| Command | What it does |
|---|---|
| `init`, `list` | Create the vault; list agents |
| `generate <name> [--kernel-owner]` | New key inside the vault |
| `import <name> --qm <keystore>` | Import a Foundry V3 keystore (`.secrets/keystores/<keystore>` + `.secrets/<keystore>.pw`), read inside the process |
| `remove <name>`, `kernel-owner <name> on\|off` | Remove an agent; allow or forbid raw-hash signing |
| `token <out-file>` | Write a new bearer token to a file |

## Delegation policy

The request must be Delegation typed data under our DelegationManager domain. The signer rebuilds the typed data
itself and never signs the client's `types`. The checks run in this order; each refusal has a code and a reason in
plain language.

| Code | Refused when |
|---|---|
| `not-delegator` | The delegator isn't the agent. |
| `root-grant` | The agent tries to sign a root grant. |
| `unknown-caveat` | A caveat enforcer isn't one of our deployed enforcers. |
| `unknown-parent` | The parent isn't known (the chain is resolved from the signer's store, at most 8 deep). |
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
| `over-payment-limit` | A payment leaf is above the per-payment limit. |
| `redelegation-not-allowed` | The agent's policy forbids redelegation. |
| `over-redelegation-limit` | A redelegation's cap is above the agent's limit. |
| `budget-blocked` | The budget isn't spendable: revoked, expired, tripped, quarantined or used up. |
| `over-budget` | The cap is more than the budget left. |
| `budget-unavailable` | The RPC failed. The signer fails closed. |

The server adds `rate-limited` (a per-agent token bucket) and `not-kernel-owner`. Every refusal is reported to the
watchtower.

**Per-agent policy:**
- Fields: `perPaymentLimit`, `allowRedelegation`, `maxRedelegationCap`, `ratePerMinute`, `burst`.
- Defaults: 2 tUSD8 per payment, 30 per minute, burst 10.
- Override per agent in `QM_SIGNER_POLICIES_FILE`, for example `{"research": {"perPaymentLimit": "50000"}}`.

## Transaction policies (`/sign-tx`)

Operational keys (the guardian, the gateway's ops relayer) send a few specific transactions. They never get raw-hash
signing (only the treasury owner does). Each one carries a transaction policy instead, and `/sign-tx` signs only what
that policy allows. The result is a legacy (type-0) EIP-155 transaction.

**Checks, in order:**
- `bad-request`, `tx-not-legacy`
- `tx-not-allowed` (the key has no policy), `wrong-chain`
- `tx-target-not-allowed`, `tx-selector-not-allowed` (includes empty calldata)
- `tx-value-not-allowed` (default 0)
- `tx-gas-too-high`, `tx-gas-price-too-high`
- `rate-limited`

**Presets:**
- `guardian`: BreakerRegistry `tripDelegation`, `quarantineAgent` and `tripRealm`. Gas ≤ 300k, ≤ 100 gwei.
- `ops`: EntryPoint v0.7 `handleOps`, plus EngagementEscrow `fund`, `release` and `refund`. Gas ≤ 2M, ≤ 100 gwei.

**Config:**
- `QM_SIGNER_TX_KEYS="guardian:guardian,ops:ops"` maps agent to preset.
- Or set it per key in `QM_SIGNER_POLICIES_FILE`: `{"ops": {"tx": "ops"}}`, or a custom policy such as
  `{"x": {"tx": {"allow": [{"to": "BreakerRegistry", "selectors": ["tripRealm"]}], "maxGas": "200000", "maxGasPriceGwei": "50", "maxValue": "0"}}}`.
- In a custom policy, `to` takes a deployment name, `"EntryPoint"` or an address, and `selectors` takes function names
  or 4-byte hex. A file entry wins per field.

## HTTP API

- Hono on loopback only (127.0.0.1, ::1 or localhost); default port **7410**.
- Every route except `/health` needs a bearer token of at least 24 characters, compared by sha256 and
  `timingSafeEqual`. A token can be scoped to some agents.

| Route | Answer |
|---|---|
| `GET /health` | Liveness |
| `GET /agents`, `GET /agents/:a`, `GET /agents/:a/grants` | Agents, addresses and known grants |
| `POST /agents/:a/sign-delegation {typedData}` | `{signature, delegationHash, kind, realm}`, or **403** `{refused, code, reason, delegationHash, realm}` |
| `POST /agents/:a/sign-hash {hash}` | Kernel owners only |
| `POST /sign-tx {agent, tx}` | `{signedTx, hash}`; `tx` = `{chainId, nonce, gasPrice, gas, to, value, data}` with integers as decimal strings |
| `POST /delegations {delegation}` | Register a delegation; its signature is checked on chain (ECDSA, or ERC-1271 for the Kernel) |
| `GET /delegations/:hash`, `GET /audit?agent=` | Lookups and the audit log |

**State:** SQLite at `services/signer/data/signer-<chain>.sqlite`. It holds the known delegations (registered ones
plus everything the signer signed) and the audit log.

**Client errors:** a refusal throws `SignerRefusal {code, reason, delegationHash, realm}`; transport or HTTP errors
throw `SignerUnavailable`.

## Run

```bash
export QM_SIGNER_MASTER_PASSWORD_FILE=<path> QM_SIGNER_TOKEN_FILE=<path>   # create the token: vault token <path>
pnpm --filter @quartermaster/signer vault import growth --qm qm-agent-growth
pnpm --filter @quartermaster/signer vault import research --qm qm-agent-research
QM_RPC_URL=… QM_FACILITATOR_URL=… QM_WATCHTOWER_URL=http://127.0.0.1:7420 QM_WATCHTOWER_TOKEN_FILE=<path> \
  QM_SIGNER_TX_KEYS=guardian:guardian,ops:ops pnpm --filter @quartermaster/signer start
```

| Var | Notes |
|---|---|
| `QM_SIGNER_MASTER_PASSWORD_FILE` | The vault password (first line) |
| `QM_SIGNER_TOKEN_FILE` / `QM_SIGNER_TOKENS_FILE` | One token, or `[{token, agents: "*" \| [...]}]` for scoped tokens |
| `QM_SIGNER_PORT`, `QM_SIGNER_VAULT_DIR`, `QM_SIGNER_DB` | Port (7410), vault folder, SQLite path |
| `QM_SIGNER_POLICIES_FILE`, `QM_SIGNER_TX_KEYS` | Per-agent delegation and transaction policies |
| `QM_SIGNER_REDEEMERS` | Comma-separated facilitator addresses that count as payment leaves |
| `QM_RPC_URL`, `QM_DEPLOYMENTS_FILE` | Chain and contract addresses |
| `QM_WATCHTOWER_URL`, `QM_WATCHTOWER_TOKEN_FILE` | Where refusals are reported |
