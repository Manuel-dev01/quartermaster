# Gateway API

The gateway is the one HTTP API the console uses: the live budget tree, receipts, approvals, kill switches, the judge
sandbox, the setup wizard, background runs and the policy assistant. Every response body is validated against the
zod contract in [`packages/api/src/index.ts`](../../packages/api/src/index.ts) **before** it's sent; a mismatch is a 500
with code `contract_mismatch` (a bug, never silent drift).

**Base URL:** `https://backend-production-0fb17e65.up.railway.app/api`
(locally: `http://127.0.0.1:4500/api`, or `http://localhost:18080/api` behind the edge under `scripts/demo-up.sh`).

Code: [`services/gateway/src/app.ts`](../../services/gateway/src/app.ts). Every env var: [Configuration](#configuration).

## Conventions
- **Amounts** are atomic tUSD8 (6 decimals) as decimal strings: `"10000"` = 0.01 tUSD8.
- **Addresses** are checksummed `0x` strings; delegation hashes are 32-byte hex.
- **Times** are ISO-8601 strings, except fields named `…At` that hold unix seconds (`expiresAt`).
- **Explorer links** are `null`, never `""`, on chains without an explorer (the local fork 440050).
- **Errors:** every non-2xx answer is `{ "error": "<plain language>", "code": "<tag>" }`. Codes: `bad_request`,
  `unauthorized`, `forbidden`, `not_found`, `conflict`, `unprocessable`, `rate_limited` (with a `retry-after` header and
  `retryAfter` field), `internal`, `contract_mismatch`, `not_implemented`, `upstream`, `unavailable`.
- **Auth:** public routes need nothing. Admin routes need `Authorization: Bearer <admin token>`
  (`QM_GATEWAY_ADMIN_TOKEN_FILE`); with no token configured they answer 503.
- **Broadcasting on Aevum** (kills, escrow funding, setup submits, revokes, runs) also needs `QM_GATEWAY_LIVE=1` on the
  server. Every tx goes through one path ([`src/tx.ts`](../../services/gateway/src/tx.ts)): simulate, lock per sender,
  pending nonce, sign through the loopback signer's allowlisted `/sign-tx`, broadcast, reconcile by hash (never a
  blind retry).
- Responses carry `cache-control: no-store`.

## Routes

### Reads (public)
| Route | Returns | Notes |
|---|---|---|
| `GET /api/health` | `Health {ok, chainId, services}` | Pings RPC, facilitator, vendors, indexer, receipts, watchtower, signer. Cached 5 s; always 200 |
| `GET /api/org` | `Org` | Treasury and balance, CFO, guardian, facilitator relayer and its gas, contract addresses, agents |
| `GET /api/tree` | `Tree {updatedAt, nodes: TreeNode[]}` | The live budget tree; the console polls it every ~3 s. Cached 2 s |
| `GET /api/receipts?limit&cursor` | `ReceiptsPage {items: Receipt[], cursor}` | Newest first. Falls back to the indexer (stage `sequenced`, unsigned) if the receipts service is down |
| `GET /api/receipts/export.csv` | `text/csv` | Finance export; guarded against formula injection |
| `GET /api/receipts/:id/lineage` | `Lineage {receiptId, hops: LineageHop[]}` | Each hop of the receipt's authority chain, leaf first, with labels, caveats and the delegator's signature |
| `GET /api/stats?tzOffset=<min>` | `Stats` | Spent today / last 7 days / per agent, failed payments, pending approvals |
| `GET /api/approvals` | `Approval[]` | The approval queue shared with the agent runtime, MCP and the CLI |
| `GET /api/alerts` | `Alert[]` | Watchtower alerts for the treasury (the gateway adds the watchtower token server-side) |
| `GET /api/settlements/:id` | `Settlement` | The facilitator's `/settlements/:id`, proxied |
| `GET /api/vendors` | `Vendor[]` | Vendor catalog plus an ERC-8004 check per vendor and its cached reputation. Cached 30 s |
| `GET /api/runs/:id/events` | `text/event-stream` | Run events (see [Runs](#background-runs)) |

```bash
curl -s https://backend-production-0fb17e65.up.railway.app/api/stats
# {"updatedAt":"…","today":{"spent":"10000","payments":1},"week":{…},"byAgent":[…],"failedWeek":0,"pendingApprovals":0,…}
```

A `TreeNode`:
```json
{
  "id": "0x7b5f…", "parentId": "0x63cf…", "kind": "grant",
  "delegator": "0x50e7…", "delegate": "0x3Ab7…", "delegatorLabel": "Growth", "delegateLabel": "Research",
  "cap": "50000", "spent": "18000", "remaining": "32000", "period": null, "expiresAt": 1795284286,
  "status": "frozen", "statusReason": "a guardian has frozen this branch",
  "caveats": ["0x50e7… lets 0x3Ab7… spend from this budget.", "At most 0.05 tUSD8 in total.", "…"],
  "createdAt": "…", "breaker": { "code": 2, "link": "0x7b5f…", "agent": null }, "revokeBy": null, "revokedTx": null
}
```
`status` is one of `active`, `revoked`, `expired`, `frozen`, `quarantined`, `spent`, taken from the first blocking link
on the path to the root. `remaining` is the smallest cap left along that path.

A `Receipt` has `id`, `tx`, `explorerUrl`, `block`, `stage` (`signed` … `verified`, `failed`, `orphaned`) with a
plain `stageText`, `payer` (the treasury), `payee` and `payeeLabel`, `amount`, `purpose`, `authorityChain` (leaf → root
hashes), `agent`, `createdAt`, the receipts service's EIP-712 `signature`, and `purposeText`.

### Approvals
| Route | Auth | Body → result |
|---|---|---|
| `GET /api/approvals/:id/draft` | public | → `ApprovalDraft {approvalId, draftId, kind, treasury, hash, signWith, summary, expiresAt}`: the Kernel-wrapped hash the treasury owner's wallet signs (own org) |
| `POST /api/approvals/:id/approve` | admin for the demo org; **none** for an own-org approval that carries `{draftId, signature}` | `ApproveRequest` → `ApproveResult {approval, delegationHash, tx}`. Own-org signatures are checked with ERC-1271 `isValidSignature` on the treasury before anything is recorded. An approved escrow hire is funded within ~5 s if no runtime picks it up |
| `POST /api/approvals/:id/reject` | admin | `{reason?}` → `Approval` |

### Kill switches and revocation (admin)
| Route | Body | What happens on chain |
|---|---|---|
| `POST /api/kill` | `{action: "tripDelegation", delegationHash, reason}` · `{action: "quarantineAgent", agent, reason}` · `{action: "tripRealm", reason}` | One guardian tx on the BreakerRegistry (~51k gas). → `TxResult {tx, explorerUrl, status, gasUsed}` |
| `POST /api/kill/reset` | `{action: "resetDelegation", delegationHash}` · `{action: "releaseAgent", agent}` · `{action: "resetRealm"}` | One treasury UserOp: the CFO signs, the ops key relays `handleOps` (~110k gas on a fork) |
| `POST /api/revoke` | `{delegationHash}` | Permanent `disableDelegation`: a treasury UserOp for a demo-treasury grant, or the sandbox issuer's own tx for a sandbox session. Other delegators' keys aren't held by the gateway (`TreeNode.revokeBy` is null and the call is refused) |

```bash
curl -s -X POST "$GATEWAY/api/kill" -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d '{"action":"tripDelegation","delegationHash":"0x63cf…","reason":"Freeze Growth"}'
```

### Judge sandbox (public, rate-limited)
| Route | Body → result |
|---|---|
| `POST /api/sandbox/session` | `{address, captcha?}` → `SandboxSession {address, chain, cap, expiresAt, vendorsUrl, facilitatorUrl, remaining}` |
| `GET /api/sandbox/session/:address` | → `SandboxSession` |

The browser generates a key and sends only its address. The gateway's sandbox issuer signs it a redelegation: **0.05
tUSD8 for 30 minutes**, under the issuer's root grant from the treasury (1 tUSD8 total, 0.5 per day, ERC-8004-verified
payees with score ≥ 80, expires 2026-12-31). `chain` is `[session, root]`; the browser adds the payment leaf and pays the
vendor directly; the facilitator's relayer pays the gas.

Abuse controls, in order: optional captcha; one live session per address (asking again returns it); the org's own
addresses refused; **5 sessions per IP per hour, 20 per minute overall**; a daily off-chain budget of 1 tUSD8 of caps;
the issuer's on-chain budget checked before signing.

### Setup wizard (public, rate-limited: 5 per IP per hour, 30 per hour overall)
| Route | Body → result |
|---|---|
| `POST /api/setup/kernel` | `{owner, initialGrant?}` → `SetupKernelPlan {kernel, deployed, userOpHash, userOp, steps}`. One UserOp that deploys the owner's Kernel v3.1, installs the DelegationManager as executor and makes the owner a guardian. 409 if this owner already has one |
| `POST /api/setup/kernel/submit` | `{userOp, signature}` → `TxResult`. Only plans this gateway built; signature checked, op simulated, relayed by the ops key as `handleOps` (335,899 gas on a fork). Resubmitting returns the same tx |
| `POST /api/setup/grant/draft` | `{kernel, delegate, policy}` → `SetupGrantDraft {kernel, delegationHash, delegation, typedData, summary}`. `typedData` is Kernel v3.1's EIP-712 wrapper (`Kernel` / `0.3.1`) for `eth_signTypedData_v4` |
| `POST /api/setup/grant` | `{delegation, label?}` → `SetupGrantResult`. The signature (`0x00 ‖ wallet signature`) is checked with ERC-1271 on the new treasury before the grant is registered |
| `GET /api/setup/treasury/:kernel` | → `SetupTreasury {kernel, owner, balance, grants}` |

The relayer pays the outer tx; the UserOp's gas price is 0, so it needs no prefund and no paymaster.

### Policy assistant (public, 30 per IP per hour)
`POST /api/policy/preview` with `{text, parent?}` → `PolicyPreview {policy, plain, warnings}`. A DeepSeek model turns
"Research can spend $5 a day on data vendors for 24 hours" into a structured policy; code (not the model) clamps the
numbers, writes the plain-English lines and adds warnings (cap above the parent's remaining budget, outlives the
parent, looser period). **Nothing is signed**: a human reviews it and signs in the wallet.

### Background runs (admin to start, public to watch)
| Route | Body → result |
|---|---|
| `POST /api/showcase/run` | → `202 RunStarted {id, eventsUrl}`. Runs the scripted showcase |
| `POST /api/redteam/run` | `{cases?: string[]}` → `202 RunStarted` |
| `GET /api/runs/:id/events` | SSE: unnamed `data: <RunEvent JSON>` events with `id: <seq>`; resume with `Last-Event-ID` or `?after=`; `: ping` comments keep the stream alive |

One run at a time, a 120 s cooldown and a 900 s timeout. On Aevum both refuse unless `QM_GATEWAY_LIVE=1`.

`RunEvent`: `{runId, seq, at, actor, step, status, note, tx, explorerUrl, done, pass}`; the last event has `done: true`.

### Registry (admin)
`POST /api/registry/delegations` with `{delegations: Delegation[], kind?, label?}` → `{hashes}`. Runtimes that sign
grants off-chain use it so the tree shows them before they're first spent.

## Typed client
The console's typed client and hooks validate the same schemas:
[`apps/console/src/lib`](../../apps/console/src/lib). In your own TypeScript, import the schemas:
```ts
import { Tree, Receipt } from "@quartermaster/api";
const tree = Tree.parse(await (await fetch(`${GATEWAY}/api/tree`)).json());
```

## Configuration
Tokens are read from `NAME_FILE` (a path) or from plain `NAME`.

| Var | Default | Notes |
|---|---|---|
| `QM_GATEWAY_HOST` / `QM_GATEWAY_PORT` (or `PORT`) | 127.0.0.1 / 4500 | use 0.0.0.0 in containers |
| `QM_RPC_URL`, `QM_RPC_TIMEOUT_MS` | rpc-test.qday.info, 20000 | HTTPS |
| `QM_DEPLOYMENTS_FILE`, `QM_AGENTS_FILE` | deployments/44005{,.agents}.json | |
| `QM_TREASURY` | from docs/evidence/g1-44005-a.json | |
| `QM_FACILITATOR_URL`, `QM_VENDORS_URL` | :8402, :4100 | server-side |
| `QM_FACILITATOR_PUBLIC_URL`, `QM_VENDORS_PUBLIC_URL` | = server-side | what browsers get in sandbox sessions |
| `QM_INDEXER_URL`, `QM_RECEIPTS_URL` | unset | the tree's indexer feed; receipts with indexer fallback |
| `QM_WATCHTOWER_URL`, `QM_WATCHTOWER_TOKEN(_FILE)` | unset | admin token (`source: "*"`) for `/alerts` and the observer |
| `QM_SIGNER_URL`, `QM_SIGNER_TOKEN(_FILE)` | unset | loopback signer |
| `QM_GATEWAY_CFO_KEY`, `_GUARDIAN_KEY`, `_OPS_KEY`, `QM_SANDBOX_ISSUER_KEY` | cfo, guardian, ops, sandbox | vault names |
| `QM_GATEWAY_ADMIN_TOKEN(_FILE)` | unset (admin routes off) | ≥ 24 characters |
| `QM_GATEWAY_LIVE` | unset | `1` allows broadcasting on 44005 (kills, escrow funding, setup submits, runs) |
| `QM_GATEWAY_DB`, `QM_APPROVALS_DB` | data/gateway.sqlite, the agents' queue | |
| `QM_GATEWAY_CORS_ORIGINS` | `*` | comma-separated |
| `QM_GATEWAY_TRUST_PROXY` | unset | `1` takes the client IP from `x-forwarded-for` (behind a proxy) |
| `QM_GATEWAY_TREE_CACHE_MS`, `_TREE_HIDE_AFTER_S` | 2000, 86400 | |
| `QM_GATEWAY_RUN_COOLDOWN_S`, `_RUN_TIMEOUT_S`, `_SHOWCASE_ARGS`, `_REDTEAM_ARGS` | 120, 900, "", "" | |
| `QM_GATEWAY_ESCROW_GRACE_MS`, `_APPROVE_WAIT_MS` | 5000, 30000 | |
| `QM_SANDBOX_CAP`, `_TTL_S`, `_DAILY_BUDGET`, `_IP_PER_HOUR`, `_GLOBAL_PER_MIN` | 50000, 1800, 1000000, 5, 20 | atomic tUSD8 |
| `QM_SANDBOX_ROOT_FILE` | data/sandbox-root.json | written by the bootstrap |
| `QM_SANDBOX_CAPTCHA_VERIFY_URL`, `QM_SANDBOX_CAPTCHA_SECRET(_FILE)` | unset | optional captcha |
| `QM_FACILITATOR_DB`, `QM_GATEWAY_OBSERVE_POLL_MS` | unset, 5000 | facilitator ledger observer |
| `QM_GATEWAY_POLICY_IP_PER_HOUR`, `_SETUP_IP_PER_HOUR`, `_SETUP_GLOBAL_PER_HOUR` | 30, 5, 30 | |
| `QM_GATEWAY_ADDRESSES_FILE`, `QM_GATEWAY_LABELS` | unset | labels (`name 0xaddr` lines / JSON) |
| `QM_GATEWAY_CFO_ADDRESS`, `_GUARDIAN_ADDRESS` | unset | /api/org fallback when the signer is down |
| `DEEPSEEK_API_KEY` | unset | policy assistant (and inherited by the showcase child) |
| `QM_EXPLORER_TX` | https://explorer-test.qday.info/tx/ | |

### Run
```bash
# signer (loopback) with the gateway's keys and tx policies
QM_SIGNER_MASTER_PASSWORD_FILE=<pw> QM_SIGNER_TOKEN_FILE=<tok> QM_SIGNER_TX_KEYS=guardian:guardian,ops:ops \
  QM_SIGNER_POLICIES_FILE=<{"sandbox":{"maxRedelegationCap":"50000","ratePerMinute":120,"burst":20}}> pnpm --filter @quartermaster/signer start
# gateway
QM_RPC_URL=… QM_FACILITATOR_URL=… QM_VENDORS_URL=… QM_INDEXER_URL=… QM_RECEIPTS_URL=… QM_WATCHTOWER_URL=… QM_WATCHTOWER_TOKEN_FILE=… \
QM_SIGNER_URL=http://127.0.0.1:7410 QM_SIGNER_TOKEN_FILE=<tok> QM_GATEWAY_ADMIN_TOKEN_FILE=<admin> \
  pnpm --filter @quartermaster/gateway exec tsx --env-file-if-exists=../../.env src/main.ts
```
- **Packaging:** the gateway imports parts of `services/agents` by relative path, so its image needs the whole monorepo. Background runs also need `services/agents`, `services/redteam` and the agents' keystores.
- **Health:** `/api/health` answers 200 whatever the result.
