# Handoff: services/soak (Phase 5 soak, gate G5), 2026-12-01

**Status: done; ready for the lead's go-live steps.**
- Nothing is committed, pushed, broadcast to Aevum or deployed.
- Fork stack 51 is down, and no process of mine is running.
- `.env` and `.secrets` were never read. The qm-cfo keystore was used by path inside `cast` only.
- gitleaks is clean on `services/soak`, `services/vendors` and `deploy/supervisor.mjs`.
- No new npm dependencies.

**Not mine:** the working tree also has edits I didn't make. These are `DEVLOG.md`, `apps/console/*`, `contracts/*` and `packages/sdk/*`, from another session; leave them to their owner.

## What's here
`@quartermaster/soak`: scripted agents (no LLM) making steady erc7710 micro-payments on Aevum. They pay MarketData's new `/marketdata/tick` (0.0001 tUSD8) through the public vendors and facilitator URLs, from a dedicated treasury grant.
- Agent keys live in the signer vault and are used through `remoteSigner`, with a token scoped to the soak keys.
- Payments go through the SDK's `payX402`, the product path: the payee is checked against ERC-8004, the budget is checked, and a single-use leaf is signed in the signer.

| File | What |
|---|---|
| `src/config.ts` | All settings come from the environment (table below). Token by path, never logged. |
| `src/schedule.ts` | Pure functions: `nextDelay` (mean ± jitter), `backoff` (exponential, capped), `periodWindow`, and `decide` (go, wait or stop, with a plain reason). |
| `src/store.ts` | node:sqlite: payments (state machine below), agent links, relayer samples and meta. A run is keyed by the root hash. Restart recovery. |
| `src/runner.ts` | `SoakRunner`: the round-robin scheduler, stop conditions, per-agent halts, backoff, and four background loops (reconcile, receipts, relayer, finality). Also `capturingSigner` and `classifyFailure`. |
| `src/setup.ts` | `prepare()`: context, root file, signer keys, agents' links (tree mode). Also `sdkPayer`, `httpFacilitator` and `rpcChain`. Refuses 44005 unless `QM_SOAK_LIVE=1`. |
| `src/root.ts` | Root grant(s), signed off-chain by qm-cfo, in two shapes (below). Writes and reads the root file. |
| `src/stats.ts`, `src/report.ts` | Live stats and the evidence page: `docs/evidence/soak-<chain>.md` and `.json`. |
| `src/server.ts`, `src/main.ts` | `start`: read-only HTTP `/health` and `/stats` on :4600. `report`: from the DB, or `--from <url>`. |
| `scripts/bootstrap.ts` | The lead's one-time off-chain signing, via `castSigner("qm-cfo")`. |
| `fork-evidence/{tree,flat}/soak-440050.{md,json}` | The fork run's reports. |

**Two shapes**, chosen at bootstrap:
- **tree**: treasury → soak-lead → agent → leaf. That is 3 links, like G2, and the lead signs each agent's link in the signer.
- **flat** (`--flat`): treasury → agent → leaf. That is 2 links, with one root per agent and the cap and daily limit split evenly.

**Payment states:**
- `started` → `signed` (the leaf hash is recorded synchronously, before the SDK can send the header) → `settled`, `refused` or `failed`;
- `pending` or `unknown` → reconciled from the facilitator's `/settlements/erc7710:<leafHash>` → `settled`, `failed` or `abandoned`.

An unknown payment is **never re-sent**. The SDK retries only the same header while the facilitator says pending.

**Safety rails** (all in `decide()`, all unit-tested):

| Rail | Default |
|---|---|
| Stop at a maximum settled count | 1,050 |
| Stop at a maximum tUSD8 spend | 0.12, with payments in flight reserved |
| Stop at a **maximum relayer gas** | 0.7 tQDAY from receipts, plus estimates |
| Stop at a maximum run time | 72 h |
| Stop at a maximum error count | 150 |
| Stop when every agent is halted | — |
| Halt an agent after refusals in a row | 2 (the watchtower trips at 3) |
| Pause while the relayer is low | below 0.08 tQDAY, so the judge sandbox keeps its gas |
| Pause near the root's daily limit | 95 % |
| Exponential backoff after errors | 30 s up to 30 min |
| Per-payment timeout | 240 s |
| Price ceiling, checked before signing | 0.0001 tUSD8 |

## Tests
- **Unit: `pnpm --filter @quartermaster/soak test`, 29/29.** Covers the schedule, stop and wait rules, the gas budget, stats, the store and restart recovery, the report and API, and the runner against fakes: count and spend stops, halts, signer refusal vs RPC error, pending → reconcile, unknown → abandoned, backoff, relayer pause and resume, restart resume.
- **Vendors: 6/6** (the new tick test is included). **Typecheck:** clean for soak, vendors, gateway, redteam and agents.
- **Supervisor smoke (edge only):**
  - Flag off: `QM_SERVICES=soak` logs "not starting the soak", nothing is spawned, and `/soak` returns 404.
  - Flag on: `/soak/*` is routed and `/healthz` lists soak.
- **Fork: `bash scripts/fork-stack.sh up 51`, then `pnpm --filter @quartermaster/soak test:fork`, 2/2.**
  - Setup: a real signer on a temp vault (soak keys generated inside it, scoped token), the root signed by qm-cfo via cast for the Aevum treasury, and the real runner, facilitator and vendors.

| Mode | Settled | Refused / failed | Latency p50 / p95 | Gas per payment (steady; first per link) | tUSD8 | Treasury Δ = vendor Δ |
|---|---|---|---|---|---|---|
| tree (3 links) | **50/50** | 0 / 0 | 1.7 s / 2.6 s | **640,128** (avg 643,448; first 771,861) | 0.005 | 5,000 atomic, exact |
| flat (2 links) | **50/50** | 0 / 0 | 1.6 s / 3.6 s | **542,436** (avg 549,337; first 657,105) | 0.005 | 5,000 atomic, exact |

**Finding, fixed.** The first fork run paced at ~40 payments a minute and hit the facilitator's per-payer limiter: 60 calls a minute, `/verify` and `/settle` each count, and the payer for every payment is the treasury. The soak counted `rate_limited` as a refusal, which can halt agents.
- It is now a transient failure with backoff.
- The fork test paces at ~15 a minute.
- On Aevum the soak runs at ~0.7 a minute, but it shares that treasury bucket with the judge sandbox.

## Recommendation: flat (2 links)
- **Saving:** flat uses ~98k less gas per payment (−15 %), which is ~0.1 tQDAY per 1,000 payments.
- **Budget:** about 0.85 tQDAY is available (relayer 0.32 + qm-ops 0.53).
  - tree: 1,000 ≈ **0.64** tQDAY (1,050 ≈ 0.68), leaving ~0.17 for the judge sandbox.
  - flat: 1,000 ≈ **0.55** tQDAY (1,050 ≈ 0.58), leaving ~0.27.
  - These are fork figures; Aevum's G2 3-level payment was 629k, so Aevum may be ~2 % lower.
- **What flat keeps:** the Kernel ERC-1271 root, the cap, the daily period, the expiry, the treasury's breaker, the ERC-8004 payee rule, and the single-use, redeemer-bound, purpose-tagged leaf, signed in the vault. It drops only the middle redelegation hop, which G1–G4 already showed on Aevum.
- **eip3009 was rejected.** It would be ~75k gas, but the signer signs only Delegation typed data by design, so it would need agent keys outside the vault.

## Lead's go-live steps (Railway; you run every step)

**0. Deploy the vendors change first.** Railway's vendors don't serve `/marketdata/tick` until this commit (vendors catalog + `services/soak` + supervisor) is pushed and redeployed. Nothing starts paying until steps 1–4 are done, because the soak is off by default.

**1. Soak keys, generated inside the container so they never leave it.**
```bash
railway ssh
# in the container (the service's variables are in the environment)
export QM_SIGNER_VAULT_DIR=/data/vault
for n in soak-1 soak-2 soak-3; do sh /app/deploy/bin/qm-run.sh vault generate $n; done   # tree mode: also soak-lead
sh /app/deploy/bin/qm-run.sh vault list        # note the three soak addresses
chown node:node /data/vault/agents.vault.json; exit
```
The running signer loaded the vault at startup, so it picks up the new keys at the redeploy in step 4.

**2. A signer token scoped to the soak keys.** Run this locally; the token is never printed.
```bash
T=$(node -e "process.stdout.write('qmsig_'+require('crypto').randomBytes(32).toString('hex'))")
railway variables \
  --set "QM_FILE_SOAK_SIGNER_TOKEN_B64=$(printf %s "$T" | base64 -w0)" \
  --set "QM_FILE_SIGNER_TOKENS_JSON_B64=$(printf '[{"token":"%s","agents":["soak-1","soak-2","soak-3"]}]' "$T" | base64 -w0)" \
  --set QM_SOAK_SIGNER_TOKEN_FILE=/run/qm-secrets/soak-signer-token \
  --set QM_SIGNER_TOKENS_FILE=/run/qm-secrets/signer-tokens-json
unset T
```
If `QM_SIGNER_TOKENS_FILE` is already in use on Railway, merge the entry into that JSON instead. The supervisor gives the soak only this token: it is aliased to `QM_SIGNER_TOKEN_FILE` for the soak, and the gateway's all-agents token is withheld from it.

**3. Root grants.** Run this locally. It is an off-chain qm-cfo signature through `cast`; nothing is broadcast.
```bash
pnpm --filter @quartermaster/soak bootstrap -- --flat --agents 0x<soak-1>,0x<soak-2>,0x<soak-3>
#   defaults: 0.15 tUSD8 total, 0.12/day (split per agent), expires 2026-12-15T23:59:59Z, payee score ≥ 80
#   tree instead: pnpm --filter @quartermaster/soak bootstrap -- --lead 0x<soak-lead>
railway variables --set "QM_FILE_SOAK_ROOT_JSON_B64=$(base64 -w0 services/soak/data/soak-root-44005.json)"
```
The root file isn't secret: only its delegates can use it. The supervisor seeds it to `/data/soak-root-44005.json` on boot, and **never overwrites it**. To rotate, delete the file on the volume.

**4. Funding.**
- The relayer needs about 0.6 tQDAY for the soak plus the sandbox's share, and holds ~0.32.
- Send it **0.45 tQDAY from qm-ops** (a legacy tx). The relayer address is in `<backend>/facilitator/health`.
```bash
cast send 0x<relayer> --value 0.45ether --legacy --rpc-url https://rpc-test.qday.info $(bash scripts/qm-keys.sh qm-ops)
```
- tUSD8: the treasury needs ≥ 0.15 free for the roots. It held ~1.0, shared with the sandbox's 0.5/day.

**5. Enable and redeploy.**
```bash
railway variables --set QM_SOAK_ENABLED=1 --set QM_SOAK_LIVE=1 --set QM_SOAK_MAX_GAS=0.6
railway redeploy
```
- `QM_SOAK_MAX_GAS=0.6` suits flat. Use 0.7 for tree.
- Optional: `QM_SOAK_TARGET_HOURS=24` (default) and `QM_SOAK_TARGET_COUNT=1000` (default).

**6. Watch.**
- `curl <backend>/healthz` should show `soak` ok.
- `curl <backend>/soak/stats` gives the counts, p50/p95, gas, tQDAY, tUSD8, relayer and samples.
- Logs: `railway logs | grep '\[soak\]'`.
- The soak stops itself at 1,050 settled, 0.12 tUSD8 or the gas budget. To stop early, unset `QM_SOAK_ENABLED` and redeploy.

**7. Evidence.**
```bash
pnpm --filter @quartermaster/soak report -- --from https://backend-production-0fb17e65.up.railway.app/soak
# → docs/evidence/soak-44005.md and .json (10 sample tx links, explorer-linked)
```

**Optional:** tighten the soak keys' signer policy in `deploy/config/signer-policies.json`. Add `"soak-1": {"perPaymentLimit": "1000", "allowRedelegation": false}`, and the same for soak-2 and soak-3. The default per-payment limit is 2 tUSD8; the on-chain caps bound it anyway.

**Local alternative:** run a local signer with the soak keys, then:
```bash
QM_SOAK_LIVE=1 QM_SIGNER_URL=http://127.0.0.1:7410 QM_SOAK_SIGNER_TOKEN_FILE=<path> \
QM_SOAK_VENDORS_URL=<backend>/vendors QM_SOAK_FACILITATOR_URL=<backend>/facilitator \
  pnpm --filter @quartermaster/soak start
```
It needs a machine that stays up for ~24 h.

## Expected cost and duration (defaults, flat)
- **Pace:** 1,000 payments in 24 h means a mean gap of 86.4 s with ±40 % jitter, round robin over 3 agents. Each Aevum payment takes ~10–15 s end to end.
- **Stops:** 1,050 settled, or 0.12 tUSD8, or the gas budget.
- **tUSD8:** 1,000 × 0.0001 = **0.10** (1,050 → 0.105), to MarketData's wallet (ours).
- **tQDAY:** ≈ 0.55 per 1,000 at 1 gwei (≈ 0.58 at 1,050). It is capped by `QM_SOAK_MAX_GAS=0.6`, and paused if the relayer falls below 0.08.
- **Duration:** ~24 h to reach 1,000; 25 h to 1,050.

## Environment (all optional except the token on 44005)

| Variable | Default |
|---|---|
| `QM_SOAK_TARGET_COUNT`, `_TARGET_HOURS`, `_INTERVAL_MS`, `_JITTER` | 1000, 24, derived, 0.4 |
| `QM_SOAK_MAX_COUNT`, `_MAX_SPEND`, `_MAX_PRICE`, `_MAX_GAS`, `_MAX_HOURS`, `_MAX_ERRORS`, `_MAX_REFUSALS` | 1050, 0.12, 0.0001, 0.7, 72, 150, 2 |
| `QM_SOAK_MIN_RELAYER`, `_PERIOD_HEADROOM`, `_GAS_ESTIMATE` | 0.08, 0.95, 700000 |
| `QM_SOAK_BACKOFF_MS`, `_BACKOFF_MAX_MS`, `_PAY_TIMEOUT_MS`, `_PAUSE_CHECK_MS` | 30 s, 30 min, 240 s, 60 s |
| `QM_SOAK_RECONCILE_MS`, `_RECONCILE_GRACE_MS`, `_RECEIPTS_MS`, `_RELAYER_MS`, `_FINALITY_MS` | 30 s, 10 min, 20 s, 5 min, 10 min |
| `QM_SOAK_VENDORS_URL`, `_FACILITATOR_URL`, `_RESOURCE` | supervisor: public edge; `/marketdata/tick` |
| `QM_SIGNER_URL`, `QM_SOAK_SIGNER_TOKEN_FILE`, `QM_SOAK_LEAD`, `QM_SOAK_AGENTS` | :7410, required, soak-lead, soak-1..3 |
| `QM_SOAK_ROOT_FILE`, `QM_SOAK_DB`, `QM_SOAK_HOST`/`_PORT` | data/…, data/…, 127.0.0.1:4600 |
| `QM_SOAK_LIVE` | must be 1 on 44005 |
| `QM_SOAK_ENABLED` | supervisor: spawn and route only when 1 |

## Changes outside services/soak
- **`services/vendors`, additive:**
  - `catalog.ts`: `VendorResource`, optional `VendorSpec.more`, and the MarketData tick.
  - `app.ts`: mounts `more` resources with the same paywall; the card gets an additive `more`.
  - `index.ts`: type export.
  - `test/app.test.ts`: one new test.
- **`deploy/supervisor.mjs`, additive:**
  - `QM_SOAK_ENABLED` gate and `SERVICES.soak` (port 4600, after facilitator, vendors and signer; scoped token alias);
  - `soak-root-json` seed;
  - `QM_SOAK_SIGNER_TOKEN_FILE` owned by soak;
  - `/soak/*` read-only route, only when enabled.
- **`pnpm-lock.yaml`:** the soak importer only (+34 lines).

## For the DEVLOG (lead)
Phase 5 soak package built (`services/soak`):
- **Fork stack 51:** 50/50 settled in tree mode (640k gas each) and 50/50 in flat mode (542k gas each), 0 refusals, exact tUSD8 deltas.
- **Finding fixed:** the facilitator's per-payer limiter is shared by every payment from the treasury; `rate_limited` is now transient.
- **Recommendation:** flat mode for the Aevum soak (≈0.55 tQDAY per 1,000).
