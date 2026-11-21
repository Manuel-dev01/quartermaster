# Handoff: deployment packaging (complete apart from the owner steps, 2026-11-21)

Deployment packaging and ops for Quartermaster.
- Nothing is deployed, pushed or committed by me. The earlier work is in the coordinator's checkpoint `3cb1198`; this pass edits in place.
- Nothing was broadcast to Aevum. The only txs were `anvil_setBalance` on the local fork.
- Ports 8402 and 4100 were never touched. No `.env` or `.secrets/*.pw` file was read.
- The runbook is **`docs/DEPLOY.md`**.

## What's here
| File | What |
|---|---|
| `/.dockerignore` | Keeps every secret and all local state out of every image: `.env*`, `.secrets`, keystores, `*.pw`, vaults, `*.sqlite*`, `services/*/data`, `deploy/.run`, `deploy/secrets`, fork deployments, `.git` and caches. Also excludes `contracts/`, docs and deploy-only config, so editing those doesn't rebuild images. Keeps only the manifests of spikes/examples, so the pnpm lockfile still matches. |
| `deploy/Dockerfile` | Multi-target, on `node:22.23.4-bookworm-slim` with pnpm 11.1.2. Filtered `pnpm install --prefer-offline` from a persistent store cache, so service images never download the console's Next.js; source edits re-install from the cache in seconds. The install covers `packages/**` and `services/**`. Details below. |
| `deploy/bin/qm-run.sh` | Entrypoint. Runs each package's own `start` script (`tsx X` becomes `node --import tsx X`). Also `vault <cmd>` and `all`. |
| `deploy/bin/qm-health.mjs` | Container health probe; the image has no curl. |
| `deploy/supervisor.mjs` | Zero dependencies; supervisor plus edge. Details below. |
| `deploy/docker-compose.yml` | Every service with health checks and per-service volumes. Details below. |
| `deploy/env/fork.env`, `deploy/env/aevum.env` | Compose interpolation variables: paths and public config only, so they're safe to commit. |
| `deploy/config/signer-policies.json` | The sandbox issuer's signer policy (cap 50000, 120 per minute, burst 20). Not secret. |
| `deploy/fly.toml` | One app, one machine (shared-cpu-2x, 2 GB), volume `qm_data` at `/data`. `http_service` on 8080 checks `/livez`, with `auto_stop` off. `[env]` holds public config and the secret *paths*. Validated with `tomllib`. |
| `deploy/railway.json` | Same `all` image, `/livez` health check, one replica. |
| `deploy/vercel/vercel.json` | pnpm install and build for `@quartermaster/console`, plus security headers. The console owner copies it to `apps/console/`. |
| `deploy/.gitignore` | `.run/` and `secrets/` |
| `scripts/demo-up.sh` | One command for the full stack. Details below. |
| `scripts/healthcheck.sh` | Checks through the edge. Details below. |
| `.github/workflows/images.yml` | New workflow; `ci.yml` is untouched. Details below. |
| `docs/DEPLOY.md` | The runbook. Details below. |

**Dockerfile targets:**
- `services`: one service per container.
- `services-cast`: adds `cast` from `ghcr.io/foundry-rs/foundry:v1.7.1`. Used by the gateway, whose showcase and red-team runs shell out to it.
- `console`: `next start`.
- `all` (the default, last stage): Fly and Railway.

Images run as uid 1000 (`node`). The `all` image starts as root only to chown the platform volume, then drops privileges.

**`deploy/supervisor.mjs`:**
- **Supervisor:** starts the services on loopback in dependency order, waiting on each one's `/health`, and restarts them with backoff.
- **Edge (PORT, default 8080):**
  - `/api` goes to the gateway, `/vendors` and `/facilitator` to those services (prefix stripped).
  - `/healthz` aggregates every service, the loopback-only signer included. `/livez` reports the edge itself.
  - CORS: only the origins in `QM_CORS_ORIGINS` are allowed; preflights for `PAYMENT-SIGNATURE` are answered, and the PAYMENT-* headers are exposed.
  - 64 KB header limit, no request timeout (for SSE), and a plain-language 502 on any upstream failure.
- **Secrets:** env vars named `QM_FILE_<NAME>_B64` become 0400 files in `/run/qm-secrets`, and the variables are stripped from the services' environment.
- **Per-service hygiene:**
  - Keystore, password and API-key variables go only to the service that owns them.
  - Token-name collisions are aliased: the signer gets `QM_SIGNER_WATCHTOWER_TOKEN_FILE`, the gateway gets `QM_GATEWAY_WATCHTOWER_TOKEN_FILE`.

**`deploy/docker-compose.yml`:**
- Services: anvil (profile `anvil`), facilitator, vendors, indexer, receipts, watchtower, edge, signer, gateway, console (profile `console`) and vault-init (profile `tools`, `network_mode: none`).
- Every service has a health check and its own volume.
- **The signer and gateway share the edge's network namespace.** The signer stays on 127.0.0.1, so only the edge and gateway can reach it.
- Host ports bind 127.0.0.1 and are 18080, 14500, 18402, 14100, 14400, 14200, 17420, 13000 and 18545. None of them is 8402 or 4100.
- Secrets come from `${QM_SECRETS_DIR}`, bind-mounted read-only at `/run/qm`. Values that must be env vars come from per-service env files.
- `docker compose config -q` passes in both modes.

**`scripts/demo-up.sh`** (`fork|aevum|status|logs|down [--wipe]`):
- **Fork mode** generates throwaway material into `deploy/.run/fork/`, and never prints it:
  - the facilitator and guardian dev keys, funded on the fork only;
  - the vault master password and the tokens;
  - `deployments-440050.json`.

  It then runs anvil (shanghai, 440050) and generates the vault agents: cfo is the only Kernel owner; guardian, ops, sandbox, growth, research and translator are not.
- **Every run** builds, runs `up --no-build`, and waits for `healthcheck.sh`.
- **Aevum mode** requires `QM_DEMO_AEVUM=1` and every file in `deploy/secrets/`.

**`scripts/healthcheck.sh`:**
- Checks `/livez`, `/healthz` (one line per service), `/facilitator/health` (relayer gas, LOW below 0.05 tQDAY), `/vendors/health` and `/api/health`.
- Options: `--watch N` for an uptime monitor, `--quiet`, `--console <url>`, and `--allow-down <svc>`, which reports WARN instead of failing.
- Exits non-zero on any failure.

**`.github/workflows/images.yml`:**
- Shell and node syntax checks.
- `docker compose config` in both modes.
- Parses `fly.toml`, `railway.json` and `vercel.json`.
- Asserts the `.dockerignore` rules.
- buildx with GHA cache, `push: false`, for `services`, `services-cast`, `all` and `console`.
- Scans the built image for secret and state files.
- Smoke test: vendors plus edge `/healthz`, the CORS preflight, and no ACAO for a foreign origin.

**`docs/DEPLOY.md`** covers:
- the architecture;
- the accounts, and where each credential comes from;
- secret preparation (`deploy/secrets`, the vault, `fly secrets import` from stdin);
- the Fly steps, region measurement, vault and sandbox-root upload, and going live;
- Vercel, including `QM_PROXY_ALLOW`;
- gas and token top-ups, with costs;
- monitoring, rotation per secret, and rollback with volume snapshots;
- the local stack, Railway, the required code changes and the known limits.

## What I verified
- **Images:** `quartermaster/services:local` is 253 MB, and `quartermaster/services-cast:local` also builds.
  - The CI scan finds no `.env`, `*.pw`, `*.sqlite*`, vault, keystore or `.secrets` file in the image. Only `apps/console/.env.example` is present, and that's expected.
  - The entrypoint rejects unknown services with exit 64.
  - Node 22.23.4; the container runs as uid 1000.
- **Edge smoke test** (vendors container behind the edge):
  - `/healthz` 200 with an aggregate.
  - `/vendors/health` 200.
  - A preflight from an allowed origin returns 204 with `access-control-allow-origin` and `allow-headers: payment-signature`.
  - A foreign origin gets no ACAO.
- **`demo-up.sh fork`, run 1 (2026-11-21):** every service healthy except receipts, which is expected on a fork.
  - facilitator, vendors, indexer, watchtower, signer, gateway, the edge, `/facilitator` (relayer 100.0000 tQDAY, on the fork) and `/vendors` and `/api` all reported ok.
  - receipts showed **HTTP 503**: `finality.lastError` read "Couldn't read finality from http://anvil:8545 (the RPC rejected a call: Method not found)". Ingest was fine.
  - The gateway's `/api/health` showed every dependency true except receipts.
- **Final run** after this pass's changes: see "Final verification" below.

## Final verification
**Run 3, `bash scripts/demo-up.sh fork`, 2026-11-21: exit 0, with every check green and receipts at the allowed fork WARN.** The build ran from scratch with the final Dockerfile.

```
  ok    edge           http://127.0.0.1:18080
  ok    facilitator    HTTP 200 20 ms
  ok    vendors        HTTP 200 14 ms
  ok    indexer        HTTP 200 16 ms
  WARN  receipts       HTTP 503 16 ms (allowed on a fork: anvil has no zkevm_* RPCs; docs/DEPLOY.md §12.1)
  ok    watchtower     HTTP 200 13 ms
  ok    signer         HTTP 200 12 ms
  ok    gateway        HTTP 200 15 ms
  ok    /facilitator   relayer gas 100.0000 tQDAY
  ok    /vendors
  ok    /api
```

- **Live CORS** through the edge for the console origin `http://localhost:13000`:
  - `OPTIONS /facilitator/verify` → 204 with ACAO.
  - `GET /vendors/marketdata` → 200 with ACAO.
- **Gateway `/api/health`:** `{"ok":true,"chainId":440050,…}`. Every dependency is true except receipts.
- **Signer vault:** cfo (Kernel owner), guardian, ops, sandbox, growth, research and translator. Only cfo is an owner, which matches the `/sign-tx` design.
  - `QM_SIGNER_TX_KEYS=guardian:guardian,ops:ops` and the policies file render in the compose config.
  - The signer's startup log doesn't print tx policies, so the `/sign-tx` refusals themselves weren't exercised here. The signer's own tests cover them (51/51).
- **Build fix in this pass:** run 2 failed in a whole-workspace `pnpm fetch`. The npm registry returned error 23 for the console's new `next@16.4.5` and its swc binary.
  - The Dockerfile now does filtered `pnpm install --prefer-offline --network-concurrency 4` with fetch retries, so service images never download Next.js. Run 3 built cleanly.
  - The `console` target still downloads Next.js. It wasn't built locally; CI builds it.
- **Not run locally:** the `all` and `console` targets. CI builds both (`images.yml`). `all` is `services-cast` plus `USER root` and `CMD all`, and the supervisor path itself ran as the compose edge.
- **Stopped afterwards** with `bash scripts/demo-up.sh down fork`. The volumes and `deploy/.run/fork` are kept; `down fork --wipe` removes them.

## Owner go-live checklist
Commands are in `docs/DEPLOY.md`; the section numbers below refer to it. You run every step.

**Accounts and credentials** (DEPLOY.md §2):
1. **Fly.io:** sign up at https://fly.io/app/sign-up (a card is needed). Install `flyctl` and run `fly auth login`.
2. **Vercel:** sign up at https://vercel.com/signup with GitHub. The Hobby plan is enough.
3. **Reown project id** (public, `NEXT_PUBLIC_WC_PROJECT_ID`): https://cloud.reown.com → Create project → copy the Project ID. Add the Vercel domain to the allowed domains.
4. **DeepSeek API key** (secret, `DEEPSEEK_API_KEY`): https://platform.deepseek.com → API keys. Top up a few dollars.
5. **Optional Cloudflare Turnstile** for the sandbox captcha: https://dash.cloudflare.com → Turnstile. The site key goes to the console; the secret key goes to `QM_SANDBOX_CAPTCHA_SECRET`.
6. **Gas:** fund the relayer, guardian and ops from https://faucet.qday.info (5 tQDAY a day) or Discord `/faucet`. Aim for at least 1 tQDAY on the relayer (§6). Make sure the treasury holds at least 5 tUSD8.

**Secrets and vault** (DEPLOY.md §3, local and offline):
7. Fill `deploy/secrets/`:
   - copy the relayer, receipts and guardian keystores and their `.pw` files from `.secrets/`;
   - generate the tokens and a new vault master password (§3.2);
   - create `receipts.env` and `gateway.env`.
8. Build the deployment vault (§3.3):
   - `vault import cfo --qm qm-cfo --kernel-owner`;
   - `vault import guardian` and `vault import ops`, **without** `--kernel-owner`;
   - import growth, research and translator;
   - `vault generate sandbox`.
9. Run the gateway's sandbox bootstrap (signed off-chain by qm-cfo) into `deploy/secrets/sandbox-root-44005.json` (§4.6).

**Backend on Fly** (DEPLOY.md §4):
10. Edit `deploy/fly.toml`: `app`, `QM_PUBLIC_URL`, `QM_CORS_ORIGINS`, `QM_GATEWAY_CORS_ORIGINS`, `QM_ROOT_REDIRECT` and `primary_region`.
11. Run `fly apps create <app>`, measure the RPC latency per region (the loop in §4.2), then `fly volumes create qm_data --size 3 --region <r>`.
12. Build `deploy/secrets/fly.secrets` (§3.4), run `fly secrets import -a <app> --stage < deploy/secrets/fly.secrets`, then delete the file.
13. `fly deploy . --config deploy/fly.toml --dockerfile deploy/Dockerfile -a <app>`
14. Upload the vault and the sandbox root:
    - `fly ssh console -C "mkdir -p /data/vault"`;
    - `fly ssh sftp shell`, then put both files;
    - `fly machine restart`.
15. `bash scripts/healthcheck.sh --base https://<app>.fly.dev` must be all green, receipts included: on Aevum the `zkevm_*` calls exist.

**Console on Vercel** (DEPLOY.md §5):
16. Import the repo with Root Directory `apps/console`, Node 22.x, and the `deploy/vercel/vercel.json` commands. Set these env vars:
    - `NEXT_PUBLIC_GATEWAY_URL=https://<app>.fly.dev`
    - `NEXT_PUBLIC_WC_PROJECT_ID`
    - `NEXT_PUBLIC_NETWORKS=aevum`
    - `NEXT_PUBLIC_REPO_URL`
    - `QM_PROXY_ALLOW=https://<app>.fly.dev` (server env)

    **Never set `RELAYER_PRIVATE_KEY`.** Then deploy.
17. Put the Vercel production origin into the CORS and redirect values in `fly.toml`, and `fly deploy` again.

**Go live and run the demo:**
18. Test from a fresh browser: landing → sandbox → a settled payment in under 2 minutes (G4). Include one 4-link payment, to check the large header gets through Fly's proxy (§13).
19. As the owner, flip `fly secrets set QM_GATEWAY_LIVE=1 QM_WATCHTOWER_LIVE=1`.
20. Judging (12–15 Dec):
    - uptime monitor on `/healthz`;
    - `healthcheck.sh --watch 60`;
    - daily faucet top-up of the relayer;
    - a volume snapshot before every deploy (§9).
21. Log the tx hashes with explorer links in `DEVLOG.md`.

## Required code changes (other agents; details in DEPLOY.md §12)
1. **receipts: health on forks (confirmed).** Change `/health` in `src/api.ts` so finality counts only off dev chains: `ok = !stale(ingest) && (opts.devMode || !stale(finality))`, plus `finalityRequired` in the body. Optionally, in `finalityOnce()`, stop polling on a `-32601` from a dev chain. Also add `QM_RECEIPTS_ADMIN_TOKEN_FILE`.
2. **gateway:** keep `/api/health` honest. Its client IP is the first `X-Forwarded-For` hop (`QM_GATEWAY_TRUST_PROXY=1` is set). `QM_TREASURY` is set explicitly, because the default reads `docs/evidence/`, which isn't in the image. It also needs SSE heartbeats at least every 30 s for Fly's proxy.
3. **console:** don't set `RELAYER_PRIVATE_KEY`. Optional: `output: "standalone"` in `next.config.ts` for a smaller image.
4. **Already done by others; no change needed:** vendors and facilitator CORS (`QM_CORS_ORIGINS`), and the signer's `/sign-tx` with allowlists.

## NOTICE.md additions (no new npm dependencies)
- **Images:**
  - `node:22.23.4-bookworm-slim`: Node is MIT; the Debian packages carry their own licenses.
  - `ghcr.io/foundry-rs/foundry:v1.7.1`: MIT/Apache-2.0. `cast` is copied into the `services-cast` and `all` images, and `anvil` runs the compose fork.
- **Tools:** Docker and Compose (Apache-2.0).
- **CI actions:** `docker/setup-buildx-action@v3` and `docker/build-push-action@v6` (Apache-2.0).
