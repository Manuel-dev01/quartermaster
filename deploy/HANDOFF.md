# Handoff: deployment packaging (IN PROGRESS, 2026-11-21, final verification running)

Nothing is committed, pushed or deployed, and nothing was broadcast to Aevum. Ports 8402 and 4100 were never touched.

## Status so far
- **All files are written:**
  - `deploy/{Dockerfile, docker-compose.yml, env/fork.env, env/aevum.env, fly.toml, railway.json, vercel/vercel.json, supervisor.mjs, bin/qm-run.sh, bin/qm-health.mjs, .gitignore}`
  - `/.dockerignore`
  - `.github/workflows/images.yml`
  - `scripts/demo-up.sh`, `scripts/healthcheck.sh`
  - `docs/DEPLOY.md`
- **Images built locally:**
  - `quartermaster/services:local` is 253 MB.
  - `quartermaster/services-cast:local` built too.
  - The image holds no `.env`, `*.pw`, `*.sqlite*`, vault or keystore files. The CI scan command was run against it.
- **Edge smoke test:**
  - The vendors container works through the edge.
  - A preflight from an allowed origin returns 204 with ACAO. A foreign origin gets no ACAO.
  - `/healthz` aggregates correctly.
- **`demo-up.sh fork` (2026-11-21):** every service is green except **receipts** (503).
  - facilitator, vendors, indexer, watchtower, signer, gateway, the edge, `/facilitator` (relayer funded with 100 tQDAY on the fork only) and `/api`: all ok.
  - receipts: its finality loop gets "Method not found" from anvil for `zkevm_*`. Ingest is fine.
  - This needs a code change in receipts (DEPLOY.md §12.1).
  - The stack is stopped with `demo-up.sh down fork`, and the volumes are kept.

## PAUSED 2026-11-21 (usage limit)
Nothing is running: no qm-* containers, no docker build or compose processes, and `fork-stack.sh down 23` was run. No file is half-written.

## Exact next steps (none started yet)
1. **Signer `/sign-tx`:** set `QM_SIGNER_TX_KEYS` (`guardian:guardian,ops:ops` by default) in four places:
   - the `signer:` environment in `deploy/docker-compose.yml`: `QM_SIGNER_TX_KEYS: ${QM_SIGNER_TX_KEYS:-guardian:guardian,ops:ops}`;
   - `deploy/env/fork.env` and `deploy/env/aevum.env`;
   - `deploy/fly.toml` `[env]`.

   Then update DEPLOY.md §3.3 and §12.5: guardian and ops are not Kernel owners, they sign via `/sign-tx`, and `QM_DEMO_KERNEL_OWNERS=cfo` is enough.
2. **Console `QM_PROXY_ALLOW`** (server env, from `apps/console/HANDOFF.md`). Its fallback route `/api/x402-proxy` may only reach the origins listed there.
   - In DEPLOY.md §5's table, set it to `https://<app>.fly.dev`. One origin is enough, because the edge serves both vendors and facilitator.
   - Add `QM_PROXY_ALLOW: ${QM_PUBLIC_URL:-http://localhost:18080}` to the compose `console:` environment.
   - Mention `NEXT_PUBLIC_VENDOR_TRANSPORT` (`auto` by default).
3. **Vendors and facilitator CORS (the lead is adding it):** the edge overwrites `Access-Control-Allow-Origin` with the allowed origin, and drops it for any other origin, so the two never conflict. Update DEPLOY.md §12.6 to say the edge stays authoritative for CORS.
4. **`scripts/healthcheck.sh`:** add `--allow-down <svc,...>`, which prints `WARN` with the reason and doesn't fail. Use it in `demo-up.sh fork` for `receipts` only, because anvil has no `zkevm_*`. Never use it in Aevum mode.
5. **`scripts/demo-up.sh`:** change `"${DC[@]}" "${profiles[@]}" up -d "${services[@]}"` to `up -d --no-build`. Otherwise compose rebuilds `services` and `services-cast` on every source edit.
6. **Rebuild once.** The `.dockerignore` change, which adds the md, deploy-config and demo-script exclusions, invalidates the cache. Then:
   1. `bash scripts/demo-up.sh fork` (the vault and volumes still exist from the last run in `qm-fork_*`).
   2. Record the healthcheck output here.
   3. `bash scripts/demo-up.sh down fork`.

   Optionally build `--target all` and `--target console` to confirm they build. The console is being rebuilt, so it may fail; record what happens.
7. **Final HANDOFF.** The owner checklist is DEPLOY.md §2–§5 in order:
   - accounts (Fly, Vercel, Reown, DeepSeek, optionally Turnstile);
   - `deploy/secrets` and the vault;
   - `fly apps create`, the volume, `fly secrets import`, `fly deploy`;
   - upload the vault and sandbox root, restart;
   - Vercel env, including `QM_PROXY_ALLOW`;
   - CORS and redirect on Fly;
   - healthcheck green;
   - the owner flips `QM_*_LIVE`.

   Also list the required code changes (DEPLOY.md §12) and the NOTICE additions below.

## Required code changes (see DEPLOY.md §12)
- **receipts (confirmed on the fork):**
  - `/health` is 503 on anvil because the finality poll gets `Method not found` for `zkevm_*`. On 440050 and 31337, treat finality as not applicable.
  - Add `QM_RECEIPTS_ADMIN_TOKEN_FILE`.
- **gateway:** it now runs and is healthy in compose under the names in its `src/config.ts`. New, optional variables I haven't wired: `QM_GATEWAY_CFO_ADDRESS`, `QM_GATEWAY_GUARDIAN_ADDRESS`, `QM_GATEWAY_SHOWCASE_ARGS` and `QM_GATEWAY_REDTEAM_ARGS`.
- **console:** don't set `RELAYER_PRIVATE_KEY` on Vercel. Optional: `output: "standalone"`.

## NOTICE.md additions (no new npm dependencies)
- **Images:**
  - `node:22.23.4-bookworm-slim`: Node is MIT; the Debian packages carry their own licenses.
  - `ghcr.io/foundry-rs/foundry:v1.7.1`: MIT/Apache-2.0. Its `cast` binary is copied into the `services-cast` and `all` images, and its `anvil` runs the fork in compose.
- **Tools:** Docker and Compose (Apache-2.0).
- **CI actions:** `docker/setup-buildx-action@v3` and `docker/build-push-action@v6` (Apache-2.0).
