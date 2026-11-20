# Handoff: services/gateway (Phase 4 gateway), 2026-11-21

**Status (paused 2026-11-21 for the usage limit):**
- **Code:** complete.
- **Unit tests:** 27/27 green. Typecheck is clean for the gateway, signer and api.
- **Signer:** 51/51.
- **Fork, sandbox:** 6/6 PASS. The bootstrap script (cast qm-cfo), the session, a browser-SDK payment to MarketData, the gateway reporting the spend, a kill via qm-guardian `/sign-tx`, and refusal after the kill all passed.
- **Fork, setup wizard:** written but **NOT RUN YET**. Its last attempt skipped because the fork had died with the lead's session.

See "Resume here" at the end.
- Nothing is committed, pushed or broadcast to Aevum.
- Fork stack 22 is stopped.
- The only listener in 4520–4539 is :4533, which belongs to Docker/WSL and isn't mine.
- **No new npm dependencies.** Everything was already in the lockfile, and `pnpm install --offline` ran from the root.

## What's here
`@quartermaster/gateway` is Hono on @hono/node-server, port 4500. It's the one HTTP API the console uses. Every response is parsed with its `@quartermaster/api` schema before it's sent; a mismatch becomes a 500 plus a log line. Errors are `{error}` in plain language, and a 429 carries `retry-after`.

| Route | Auth | Source |
|---|---|---|
| `GET /api/health` | public | RPC, facilitator, vendors, indexer, receipts, watchtower, signer pings. `ok` = RPC + facilitator + vendors, cached 5 s |
| `GET /api/org` | public | treasury balance (chain), cfo/guardian (signer), facilitator relayer and gas, deployments, ERC-8004 agents and gateway keys |
| `GET /api/tree` | public | the registry (below) plus SDK `getBudget` per link and `describeDelegation`. Cached 2 s, single-flight |
| `GET /api/receipts?limit&cursor`, `/export.csv` | public | the receipts service, newest first (cursor = seq). If it's down, indexer `/payments` (stage `sequenced`, no signature) and our own CSV, with a guard against formula injection |
| `GET /api/approvals` | public | the agents' approvals store (`services/agents/data/approvals-<chain>.sqlite`, shared with the runtime, MCP and CLI) |
| `GET /api/approvals/:id/draft` | public | **additive**, for own-org approvals |
| `POST /api/approvals/:id/approve` | admin (demo org) / owner signature (own org) | qm-cfo through the signer: the agents' `approveRequest` re-checks the payee and buyer. Escrow hires are funded afterwards (below) |
| `POST /api/approvals/:id/reject` | admin | |
| `GET /api/alerts` | public (the gateway adds the watchtower admin token server-side) | watchtower `/alerts?realm=<treasury>` |
| `POST /api/kill` | admin | one guardian tx (`tripDelegation`, `quarantineAgent` or `tripRealm`) via the signer's `/sign-tx` |
| `POST /api/policy/preview` | public, 30/h per IP | DeepSeek flash, then deterministic checks; never signs |
| `POST /api/sandbox/session`, `GET /api/sandbox/session/:address` | public, rate-limited | the judge sandbox (below) |
| `GET /api/settlements/:id` | public | facilitator `/settlements/:id` |
| `POST /api/showcase/run`, `POST /api/redteam/run {cases?}` | admin | child processes, one at a time, with a cooldown and a timeout |
| `GET /api/runs/:id/events` | public | SSE (`event: run`, `id: seq`, resumes from `Last-Event-ID` or `?after=`, ping every 15 s) |
| `GET /api/vendors` | public | vendors `/` plus SDK `checkPayeeAgent` (ShadyData shows `verified: false` with the reason). Cached 30 s |
| `POST /api/setup/kernel`, `/submit` | public, rate-limited | setup wizard (below) |
| `POST /api/registry/delegations` | admin | **additive**: a runtime that signs grants off-chain feeds the tree |

### Contract change (additive, `packages/api`)
- `ApprovalDraft {approvalId, draftId, kind, treasury, hash, signWith, summary, expiresAt}` and `GET /api/approvals/:id/draft`.
- `ApproveRequest` gains an optional `draftId`. Own-org flow:
  1. Get the draft.
  2. The treasury owner's wallet signs `hash`, the Kernel-wrapped hash of the exact grant, with personal_sign or raw ECDSA.
  3. `POST approve {draftId, signature}`.
  4. The gateway rebuilds the grant from the stored salt and time, then checks **ERC-1271 `isValidSignature` on the treasury** before recording it.
  An approval made this way needs no admin token.
- `RegisterDelegations` and `RegisterDelegationsResult` for `POST /api/registry/delegations`.
- Nothing existing was changed; the console agent may want the draft flow.

### Signer change (`services/signer`, as instructed): `POST /sign-tx`
The guardian and ops keys are **not** Kernel owners. They sign only allowlisted legacy txs: the guardian may call the BreakerRegistry trip functions, and ops may call `EntryPoint.handleOps` and the escrow's fund, release and refund. There are value, gas and gas-price caps, and every refusal is plain-language, audited and reported to the watchtower. `remoteSigner().signTransaction()` is the client side, and `QM_SIGNER_TX_KEYS=guardian:guardian,ops:ops` is the config. The tests are 51/51 (41 existing plus 10 new). Details are in the addendum to `services/signer/HANDOFF.md`. The gateway sends every tx through `src/tx.ts`, which simulates first, holds one lock per sender, takes the pending nonce, signs through `/sign-tx`, broadcasts, and reconciles by hash (never a blind retry).

### The live tree (`src/tree.ts`, `src/registry.ts`)
- **SQLite registry:** `QM_GATEWAY_DB`, default `services/gateway/data/gateway.sqlite` (git-ignored).
- **Feeds:**
  - The sandbox issuer's root and sessions.
  - CFO approval grants from the approvals store.
  - The indexer's `GET /events?name=RedeemedDelegation`, which carries full delegations minus signatures, so every link of every paid chain under our treasury shows up. Payment leaves (Redeemer caveat) are skipped.
  - `POST /api/registry/delegations`.
- **Per-link numbers:** each link gets one `getBudget(ctx,[link])`. The reads are batched through Multicall3 (`0xcA11…CA11`, deployed on Aevum).
- **Combining a node:**
  - Remaining is the minimum along the ancestry, and status comes from the first blocking link, leaf-first: revoked, expired, frozen (breaker 1 or 2), quarantined (breaker 3 or 4) or spent.
  - The reason names the parent link when an ancestor is the one blocking.
  - Kinds are root, grant, approval (a root carrying LimitedCalls) and leaf.
  - Inactive nodes older than `QM_GATEWAY_TREE_HIDE_AFTER_S` (24 h) are hidden; ancestors of anything shown are always kept, and the tree is capped at 300 nodes.
- **Gap:** an *unredeemed* grant signed by the agents runtime or MCP appears only once it's paid through or registered. Next step: have the runtimes POST to `/api/registry/delegations` (below).

### Escrow funding (DEVLOG open item)
When an `escrow` approval is approved, a runtime that's waiting on it (`hiring.ts` polls every 500 ms and calls `markUsed`) takes it. If nobody has taken it after `QM_GATEWAY_ESCROW_GRACE_MS` (5 s), the gateway funds it itself:
1. It reads `engagementState`: an engagement that's already funded is left alone, and if the authorization was used elsewhere it never retries.
2. It claims the approval (`markUsed`).
3. It sends `fund(...)` from the ops key.

A 10 s sweep also covers approvals made in the CLI, for example for MCP hires. `approve` returns the funding tx if it lands within `QM_GATEWAY_APPROVE_WAIT_MS` (30 s).

### Facilitator failures → watchtower
`src/observer.ts` handles this without touching the facilitator. When `QM_FACILITATOR_DB` points at the facilitator's ledger (same host), it reads the ledger read-only every 5 s and forwards each newly `failed` settlement to watchtower `/events` as `{source:"facilitator", errorReason, errorMessage, paymentPayload}`. On its first run it starts from "now", so old failures aren't replayed.
- **Gap:** payments refused at `/verify` never reach the ledger.
- **Facilitator change to make (owner: the facilitator):** in `services/facilitator/src/app.ts`, after `/verify` returns `isValid:false` and after `/settle` returns `success:false`, fire-and-forget a POST to `QM_WATCHTOWER_URL/events` with a source-scoped token. Body: `{source:"facilitator", invalidReason, invalidMessage | errorReason, errorMessage, paymentPayload}`. The watchtower already decodes it.

### Judge sandbox (`src/sandbox.ts`, `scripts/sandbox-bootstrap.ts`)
- **Bootstrap (once, off-chain):**
  - qm-cfo (via `castSigner`, the keystore read by `cast` only) signs treasury → sandbox issuer: **1 tUSD8 lifetime, 0.5 tUSD8 per day (ERC20PeriodTransfer), expires 2026-12-31**, the treasury's breaker, and ERC-8004 payees with score ≥ 80.
  - The grant is written to `QM_SANDBOX_ROOT_FILE` and registered with the signer.
- **Session:** `POST {address}` → issuer → visitor: **0.05 tUSD8, 30 min** (capped at the root's expiry), realm = treasury. It's signed by the `sandbox` key in the signer, under its pre-sign policy (`maxRedelegationCap 50000`).
- **Response:** `[session, root]` plus the public vendors and facilitator URLs. Payments go browser → vendor → facilitator, with gas paid by the facilitator relayer.
- **Abuse controls, in order:**
  1. Optional captcha (`QM_SANDBOX_CAPTCHA_VERIFY_URL` + `_SECRET`, Turnstile/hCaptcha siteverify).
  2. **One live session per address**: asking again returns it and counts nothing.
  3. The org's own addresses and contracts are refused.
  4. **5 per IP per hour** and **20 per minute globally**.
  5. **A daily off-chain budget of 1 tUSD8** of caps issued (20 sessions per day).
  6. The issuer's on-chain budget is checked before signing.
- **Worst case on chain:** 0.5 tUSD8 per day and 1 tUSD8 in total, whatever happens off-chain. Every payee must be ERC-8004-verified, and the guardian can trip the issuer's root (one tx) to stop every session.
- **Money:** each judge spends ≤ 0.05 tUSD8; a MarketData report costs 0.01. Gas for the payment (about 0.63M gas for a 2-link chain) is paid by the facilitator relayer.

### Setup wizard (`src/setup.ts`)
- **Plan:** one v0.7 UserOp for the owner's counterfactual Kernel v3.1. The factory's `getAddress(init, salt 0)` gives one treasury per owner, created directly from the Kernel factory (no meta-factory) with the ECDSA root validator. callData is a Kernel batch `execute` that installs the KernelDelegationManager as executor (G1's init encoding) and calls `BreakerRegistry.setGuardian(owner, true)` from the new realm.
- **Gas price 0:** maxFee and priority are 0, so the op needs no prefund and no paymaster. The ops key pays the outer tx.
- **Hash:** the userOpHash comes from `EntryPoint.getUserOpHash`. The owner signs it with personal_sign or raw ECDSA; Kernel's ECDSA validator accepts both.
- **Submit:** only plans this gateway built (looked up by hash, claimed once, valid 30 min). The signature is checked locally first, then the op is simulated. It's relayed as `handleOps{gas: 1.5M}` from the **ops** key, never the facilitator's relayer, and success is read from `UserOperationEvent.success`. Submitting the same plan again returns the stored tx.
- **Limits:** 5 per IP per hour and 30 per hour globally.

### Background runs (`src/runs.ts`)
- **Commands:** `node --import tsx src/showcase/run.ts` (cwd services/agents) and `src/main.ts --cases …` (cwd services/redteam), with no shell; case ids must match `/^[a-z0-9-]{1,40}$/`.
- **Parsing:** every output line becomes a RunEvent, covering journal lines, `ok`/`FAIL` checks, alerts and red-team case lines. The final event has `done: true, pass: <exit 0>`.
- **Limits:** one run at a time, a 120 s cooldown and a 900 s timeout.
- **Aevum guard:** on 44005 both routes refuse unless `QM_GATEWAY_LIVE=1`, in which case the gateway passes `QM_ALLOW_AEVUM=1` or `--target aevum --confirm-aevum`.
- The children inherit the gateway's env, so `DEEPSEEK_API_KEY` reaches the showcase.

### Policy assistant (`src/policy.ts`)
- **Model call:** `deepseek-flash` with thinking disabled, one forced strict tool `propose_policy` (flat, non-null fields), temperature 0, and `withRetry` (429/500/503). The answer is zod-validated.
- **Deterministic part:**
  - Amounts are parsed and clamped: expiry runs from 60 s to 365 d, and reputation from 0 to 100.
  - Warnings: period above the cap, per-payment above the cap or the period, reputation below 50, payees "listed".
  - With `parent`, it reads the parent's live `getBudget` and warns if the cap is above what's left, if the grant would outlive the parent, or if its period is looser.
  - The `plain` lines are generated by code, not by the model. Nothing is signed.

## Env vars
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
| `QM_GATEWAY_TRUST_PROXY` | unset | `1` takes the client IP from `x-forwarded-for` (behind Fly/Vercel) |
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

## Run
```bash
# signer (loopback) with the gateway's keys and tx policies
QM_SIGNER_MASTER_PASSWORD_FILE=<pw> QM_SIGNER_TOKEN_FILE=<tok> QM_SIGNER_TX_KEYS=guardian:guardian,ops:ops \
  QM_SIGNER_POLICIES_FILE=<{"sandbox":{"maxRedelegationCap":"50000","ratePerMinute":120,"burst":20}}> pnpm --filter @quartermaster/signer start
# gateway
QM_RPC_URL=… QM_FACILITATOR_URL=… QM_VENDORS_URL=… QM_INDEXER_URL=… QM_RECEIPTS_URL=… QM_WATCHTOWER_URL=… QM_WATCHTOWER_TOKEN_FILE=… \
QM_SIGNER_URL=http://127.0.0.1:7410 QM_SIGNER_TOKEN_FILE=<tok> QM_GATEWAY_ADMIN_TOKEN_FILE=<admin> \
  pnpm --filter @quartermaster/gateway exec tsx --env-file-if-exists=../../.env src/main.ts
```
- **Deployment packaging:** the gateway imports `services/agents/src/approvals/*` and `runtime/org.ts` by relative path, the way the MCP server does, so the image needs the whole monorepo. The background runs also need services/agents, services/redteam and the qm-* keystores.
- **Health:** `/api/health` answers 200 whatever the result.

## Tests
- **Unit:** `pnpm --filter @quartermaster/gateway test` gives **27/27**. `test/app.test.ts` has 26 and `test/observer.test.ts` has 1.
  - Every route is covered against a fake chain, fake upstreams and a **real signer** on a temp vault, and each response is parsed with its api schema.
  - Covered paths: escrow funding through `/sign-tx`, a waiting runtime winning the race, the own-org draft with an ERC-1271 check, tree freeze/revoke propagation, the receipts fallback, SSE resume, cooldown and one-at-a-time, every sandbox limit, the setup plan/submit and refusing forged plans, and the broadcast guard.
- **Fork:** `bash scripts/fork-stack.sh up 22`, then `pnpm --filter @quartermaster/gateway test:fork`.
  - It needs the qm-cfo and qm-guardian keystores, which the temp vault imports by path.
  - The signer goes on :4521 and the gateway on :4520, falling back to free ports if those are busy (something on this machine briefly held 4521 once).
  - **Fork results:**
    - `test/fork/sandbox.fork.test.ts`: **6/6 pass** (about 120 s).
    - `test/fork/setup.fork.test.ts`: not run yet.
    - Gas and timing numbers weren't captured (vitest hides console output for passing tests); rerun with `--silent=false` to get them.
- **Typecheck:** clean for the gateway, signer, watchtower and api.

## What the lead must run on Aevum
1. **Signer vault:**
   - `vault import cfo --qm qm-cfo --kernel-owner`
   - `vault import guardian --qm qm-guardian` (**no** `--kernel-owner`)
   - `vault generate ops`
   - `vault generate sandbox`
   - Then start the signer with `QM_SIGNER_TX_KEYS=guardian:guardian,ops:ops` and a policies file that gives sandbox `maxRedelegationCap 50000`.
2. **Gas:** fund **ops** with about 0.01 tQDAY. That covers setup handleOps (about 0.5M gas each) and escrow `fund` (about 0.36M). The guardian already holds about 0.005.
3. **tUSD8:** the treasury needs at least 0.5 tUSD8 for the sandbox's first day, more for more days. It held 1.021.
4. **Bootstrap:** `pnpm --filter @quartermaster/gateway sandbox:bootstrap` (with QM_RPC_URL=https://rpc-test.qday.info, QM_SIGNER_URL and QM_SIGNER_TOKEN_FILE). It's an off-chain signature with nothing broadcast, and it writes `data/sandbox-root.json`.
5. **Start the gateway** with `QM_GATEWAY_LIVE=1` and `QM_GATEWAY_TRUST_PROXY=1` behind the proxy. Set `QM_FACILITATOR_PUBLIC_URL` and `QM_VENDORS_PUBLIC_URL` to the hosted URLs, and add `QM_FACILITATOR_DB` if it runs next to the facilitator.
6. **Measure on Aevum:** gas for the first setup handleOps and the first kill.

## Open items
- **Agents runtime and MCP:** after signing a grant, POST it to `/api/registry/delegations` so unredeemed grants appear in the tree. Use `delegationToJson` shapes plus an optional kind/label.
- **Facilitator:** report `/verify` and `/settle` failures to the watchtower, as described above.
- **Console:** use the own-org draft flow (`GET /api/approvals/:id/draft`).
- **Policy assistant:** it was tested with a fake model only; one live DeepSeek call is worth doing when the key is in the env.
- **Optional:** verify the receipts signature in the gateway (`/receipts/:id/verify`) for a "verified receipt" chip.

## Resume here (exact next steps)
1. **Setup-wizard fork test:**
   - `bash scripts/fork-stack.sh up 22` (about 3 min), then `cd services/gateway && npx vitest run test/fork/setup.fork.test.ts --silent=false` (5 tests).
   - If the batch `execute` (installModule as a self-call, plus setGuardian) reverts, fall back to installModule as the only callData in `src/setup.ts` `plan()`.
   - Record the handleOps gas. Rerun the sandbox test with `--silent=false` for its numbers.
   - `fork-stack.sh down 22` afterwards.
2. **Console proposals still to adopt (apps/console/HANDOFF.md §"Contract notes"), all additive:**
   - (a) `ApiError = z.object({error, code?})` in packages/api. The gateway's `onError` should add a `code`: bad_request, unauthorized, forbidden, not_found, conflict, rate_limited, upstream or unavailable, by status.
   - (b) Bearer admin auth and CORS for `authorization` and `last-event-id`: **already done**.
   - (c) SSE: the console listens to *default* events. In `src/app.ts`, drop `event: "run"` from `writeSSE` (keep `id: seq` and `data: <RunEvent>`), and send the keep-alive as an SSE comment (`stream.write(": ping

")`) rather than a `data: {}` event. Resuming from Last-Event-ID is **already done**. Update the SSE test in `test/app.test.ts`, which filters `data: {}`.
   - (d) On the fork (chainId ≠ 44005), Org.explorer should be `""`. In `build.ts`, compute `explorer = ctx.chainId === 44005 ? cfg.explorerTx : ""`, pass that wherever `explorerTx` is used, and make the nullable `explorerUrl`s null and `TxResult.explorerUrl` `""` when it's empty. The places: kill.ts:38/40, setup.ts:218/234/244/248, runs.ts:159, receipts.ts:102, info.ts:123/176/192.
   - (e) personal_sign for the setup signature: **already done** (verified as raw or EIP-191, and passed through un-wrapped). The fork test signs with `signMessage({message:{raw}})`.
   - (f) Settlement.finality null: done. (g) The sandbox root keeps an ERC-8004 VerifiedPayee caveat: done.
   - (h) `Org.contracts` comes from every address in deployments/44005.json, which includes ERC20TransferAmount, Redeemer, LimitedCalls, PurposeTag, CircuitBreaker and VerifiedPayee enforcers. Add a unit assertion for these names.
3. Re-run `pnpm --filter @quartermaster/gateway test` and `typecheck`, and fill in the fork numbers above.
4. **Workspace-wide typecheck:** `pnpm -r typecheck` ran out of memory in services/redteam while a fork test was running at the same time, which isn't caused by my changes. Rerun it on its own.
