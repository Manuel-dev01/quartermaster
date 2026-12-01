# Deploying Quartermaster

This is the runbook for the public demo (gate G4, and Judging and Demo Day, `PLAN.md` §8). It also covers the local `docker compose` stack. Everything here is prepared for the owner to run.

> **Owner-only steps.** Never run these from an agent session (CLAUDE.md):
> - deploying to Fly, Vercel or Railway;
> - setting platform secrets;
> - any broadcast from the qm-* keystores (gas top-ups, the sandbox root, going live).

| Piece | Where it runs | Public? |
|---|---|---|
| Console (Next.js 16, `apps/console`) | Vercel | yes: the landing page |
| Backend: facilitator, vendors, indexer, receipts, watchtower, signer, gateway, plus the edge proxy | **One Fly.io machine**, one volume at `/data` | Only the edge, on one origin |
| Local or alternative | `docker compose` (`scripts/demo-up.sh`), or Railway (`deploy/railway.json`) | 127.0.0.1 only |

Contents:
1. [How it fits together](#1-how-it-fits-together)
2. [Accounts and credentials (where to get each)](#2-accounts-and-credentials)
3. [Secrets: preparing them and handing them over](#3-secrets)
4. [Deploying the backend to Fly.io](#4-backend-on-flyio)
5. [Deploying the console to Vercel](#5-console-on-vercel)
6. [Gas and token top-ups](#6-gas-and-token-top-ups)
7. [Monitoring during judging](#7-monitoring)
8. [Rotating secrets](#8-rotation)
9. [Rollback](#9-rollback)
10. [Local stack (`docker compose`)](#10-local-stack)
11. [Railway (alternative host)](#11-railway)
12. [Required code changes (owned by other agents)](#12-required-code-changes)
13. [Known limits and checks before G4](#13-known-limits)

---

## 1. How it fits together

```
browser ──► https://<console>.vercel.app                         (Vercel: Next.js console)
   │
   └──► https://<app>.fly.dev ── edge (deploy/supervisor.mjs, :8080, CORS for the console origin only)
          ├─ /api/*          → gateway      127.0.0.1:4500
          ├─ /vendors/*      → vendors      127.0.0.1:4100   (x402 paywall; the sandbox pays from the browser)
          ├─ /facilitator/*  → facilitator  127.0.0.1:8402   (public x402 facilitator: /supported, /verify, /settle)
          ├─ /healthz        → aggregate health of every service below
          └─ /livez          → the edge itself
        private, loopback only: indexer :4400, receipts :4200, watchtower :7420, signer :7410
        /data (Fly volume): the SQLite stores, the encrypted vault (/data/vault), the sandbox root
        /run/qm-secrets (machine rootfs, rebuilt each boot): keystores, password files, tokens from Fly secrets
```

**Why one machine?** The signer only listens on loopback, and `services/signer/src/config.ts` enforces that. It has to sit next to the gateway that uses it. One machine also means one volume, one set of secrets and one deploy.

**What the supervisor does on boot:**
- Writes the secret files.
- Chowns the root-owned volume, then drops to uid 1000.
- Starts the services in dependency order, waiting on each one's `/health`. It restarts any that crash, with backoff from 1 s up to 60 s.
- Routes only the three public prefixes.

**Images** (`deploy/Dockerfile`, build context = repo root):

| Target | Used by |
|---|---|
| `services` | One service per container in compose |
| `services-cast` | `services` plus Foundry's `cast`. For the gateway, whose showcase and red-team runs shell out to it on forks |
| `console` | Compose only |
| `all` (default) | Fly and Railway |

`/.dockerignore` keeps these out of every image: `.env*`, `.secrets`, keystores, `*.pw`, vaults, `*.sqlite*`, `services/*/data`, `deploy/.run`, `deploy/secrets`, `.git` and caches. CI checks the built image for them (`.github/workflows/images.yml`).

## 2. Accounts and credentials

| What | Needed for | Where to get it | Secret? |
|---|---|---|---|
| **Fly.io account + `flyctl`** | Backend | Sign up at https://fly.io/app/sign-up (a card is required). Install the CLI: on Windows `pwsh -c "iwr https://fly.io/install.ps1 -useb \| iex"`, on macOS/Linux `curl -L https://fly.io/install.sh \| sh`. Then run `fly auth login`. Expect roughly $10–15/month for one shared-cpu-2x 2 GB machine plus a 3 GB volume. | Your login. Only CI needs a token: `fly tokens create deploy -a <app>` (not needed; you deploy by hand). |
| **Vercel account** | Console | https://vercel.com/signup (GitHub login). The Hobby plan is enough. Optional CLI: `npm i -g vercel`, then `vercel login`. | Your login. CLI tokens: https://vercel.com/account/tokens (not needed). |
| **Reown (WalletConnect) project id** | The console's wallet connect, `NEXT_PUBLIC_WC_PROJECT_ID` | https://cloud.reown.com → Create project → copy the **Project ID**. Add your Vercel domain under the project's allowed domains. | No, it's public. |
| **DeepSeek API key** | The gateway's policy assistant, `DEEPSEEK_API_KEY` (ADR-002) | https://platform.deepseek.com → API keys → Create. Top up a few dollars. | **Yes** |
| **Cloudflare Turnstile** (optional) | Captcha on `POST /api/sandbox/session` | https://dash.cloudflare.com → Turnstile → Add site (your Vercel domain). The site key goes to the console; the secret key goes to the gateway as `QM_SANDBOX_CAPTCHA_SECRET`, with `QM_SANDBOX_CAPTCHA_VERIFY_URL=https://challenges.cloudflare.com/turnstile/v0/siteverify`. | The secret key is |
| **qm-* keystores** | Relayer, receipts, guardian, CFO, ops, agents | Already in `.secrets/keystores/` with their `.secrets/<name>.pw` files (`scripts/qm-keys.sh`). Fresh, pre-funded demo accounts (PLAN §8) are made the same way: `cast wallet new` into a keystore. | **Yes** |
| **API tokens** (signer, watchtower, gateway admin, receipts admin) | Service-to-service auth | Generated locally (§3.2). Each must be at least 24 characters. | **Yes** |
| **tQDAY (gas) / tUSD8** | Relayer, guardian and ops gas; treasury and sandbox funds | https://faucet.qday.info (5 tQDAY per 24 h), Discord `/faucet <addr>` (1 tQDAY + 5 tUSD8, once per account) | n/a |
| **Uptime monitor** (optional) | Judging, 12–15 Dec | Any monitor that can run a command, or an HTTP monitor such as UptimeRobot (free) on `https://<app>.fly.dev/healthz` with keyword `"ok":true` | No |
| **Railway** (only instead of Fly) | Backend | https://railway.com, CLI `npm i -g @railway/cli`, then `railway login` | Your login |

## 3. Secrets

Rules:
- Secrets never go in an image, in a committed file or in a command line. Keystores stay encrypted; their password files travel separately.
- The signer's vault is envelope-encrypted, and its master password is a separate secret.
- Agent keys never reach the LLM process.

### 3.1 Local folder (gitignored): `deploy/secrets/`
Compose's Aevum mode uses this folder directly. For Fly, you build the `fly secrets import` file from it. Use Git Bash on Windows.

```bash
mkdir -p deploy/secrets && chmod 700 deploy/secrets
cp .secrets/keystores/qm-relayer  deploy/secrets/relayer.keystore;  cp .secrets/qm-relayer.pw  deploy/secrets/relayer.pw
cp .secrets/keystores/qm-receipts deploy/secrets/receipts.keystore; cp .secrets/qm-receipts.pw deploy/secrets/receipts.pw
cp .secrets/keystores/qm-guardian deploy/secrets/guardian.keystore; cp .secrets/qm-guardian.pw deploy/secrets/guardian.pw
```

### 3.2 Tokens and the vault master password (generated, never printed)
```bash
tok() { node -e 'process.stdout.write(process.argv[1]+require("node:crypto").randomBytes(32).toString("hex")+"\n")' "$1"; }
tok ""        > deploy/secrets/signer-master.pw          # NEW master password for the deployment vault
tok qmsig_    > deploy/secrets/signer-token              # gateway → signer
tok qmwt_     > deploy/secrets/watchtower-admin-token    # gateway reads alerts (source "*")
tok qmwts_    > deploy/secrets/signer-watchtower-token   # signer reports refusals (source "signer")
tok qmgw_     > deploy/secrets/gateway-admin-token       # console admin actions (kill, approve, runs)
node -e '
  const fs = require("node:fs"), r = (f) => fs.readFileSync(`deploy/secrets/${f}`, "utf8").trim();
  fs.writeFileSync("deploy/secrets/watchtower-tokens.json", JSON.stringify([
    { token: r("watchtower-admin-token"), source: "*" },
    { token: r("signer-watchtower-token"), source: "signer" },
  ]) + "\n", { mode: 0o600 });'
printf 'QM_RECEIPTS_ADMIN_TOKEN=%s\n' "$(tok qmrc_)" > deploy/secrets/receipts.env
printf 'DEEPSEEK_API_KEY=%s\n' '<paste your DeepSeek key>' > deploy/secrets/gateway.env   # edit in an editor, not on a shared screen
chmod 600 deploy/secrets/*
```

### 3.3 The signer vault for Aevum
Build the vault locally and offline. The CLI decrypts each keystore by path inside its own process and prints names and addresses only.
- **Kernel owners:** only `cfo` is a Kernel owner.
- **Guardian and ops:** these are **not** Kernel owners. They sign only allowlisted legacy txs through the signer's `POST /sign-tx` route:
  - the guardian may call the BreakerRegistry `tripDelegation`, `quarantineAgent` and `tripRealm`, with gas ≤ 300k;
  - ops may call EntryPoint `handleOps` and the escrow's `fund`, `release` and `refund`, with gas ≤ 2M;
  - both are capped at 100 gwei and value 0.
- **Configuration:** already set in compose, the env templates and `deploy/fly.toml`: `QM_SIGNER_TX_KEYS=guardian:guardian,ops:ops`, plus `QM_SIGNER_POLICIES_FILE=/app/deploy/config/signer-policies.json`, which gives the sandbox issuer `maxRedelegationCap 50000`, 120 per minute and a burst of 20.
- **Overrides:** to tighten a preset, add a `"tx": {...}` entry for that key in the policies file (format: `services/signer/HANDOFF.md`, `/sign-tx` addendum). That file is in the image, so an override means a rebuild. Alternatively, mount a file and point `QM_SIGNER_POLICIES_FILE` at it.

```bash
export QM_SIGNER_MASTER_PASSWORD_FILE="$PWD/deploy/secrets/signer-master.pw" QM_SIGNER_VAULT_DIR="$PWD/deploy/secrets/vault"
pnpm --filter @quartermaster/signer vault import cfo        --qm qm-cfo --kernel-owner
pnpm --filter @quartermaster/signer vault import guardian   --qm qm-guardian
pnpm --filter @quartermaster/signer vault import ops        --qm qm-ops
pnpm --filter @quartermaster/signer vault import growth     --qm qm-agent-growth
pnpm --filter @quartermaster/signer vault import research   --qm qm-agent-research
pnpm --filter @quartermaster/signer vault import translator --qm qm-agent-translator
pnpm --filter @quartermaster/signer vault generate sandbox          # the sandbox issuer: signs typed delegations only
pnpm --filter @quartermaster/signer vault list
```

The result is `deploy/secrets/vault/agents.vault.json`: ciphertext only, no use without the master password.
- **Compose:** copy it into the `signer-data` volume (§10.3).
- **Fly:** upload it in §4.5.

### 3.4 The file for `fly secrets import` (built from the folder, then deleted)
`fly secrets import` reads `NAME=VALUE` lines from stdin, so no value ever appears on a command line.

```bash
b64() { base64 -w0 "deploy/secrets/$1"; }     # macOS: base64 -i "deploy/secrets/$1" | tr -d '\n'
{
  echo "QM_FILE_RELAYER_KEYSTORE_B64=$(b64 relayer.keystore)";   echo "QM_FILE_RELAYER_PW_B64=$(b64 relayer.pw)"
  echo "QM_FILE_RECEIPTS_KEYSTORE_B64=$(b64 receipts.keystore)"; echo "QM_FILE_RECEIPTS_PW_B64=$(b64 receipts.pw)"
  echo "QM_FILE_GUARDIAN_KEYSTORE_B64=$(b64 guardian.keystore)"; echo "QM_FILE_GUARDIAN_PW_B64=$(b64 guardian.pw)"
  echo "QM_FILE_SIGNER_MASTER_PW_B64=$(b64 signer-master.pw)"
  echo "QM_FILE_SIGNER_TOKEN_B64=$(b64 signer-token)"
  echo "QM_FILE_WATCHTOWER_TOKENS_JSON_B64=$(b64 watchtower-tokens.json)"
  echo "QM_FILE_SIGNER_WATCHTOWER_TOKEN_B64=$(b64 signer-watchtower-token)"
  echo "QM_FILE_WATCHTOWER_ADMIN_TOKEN_B64=$(b64 watchtower-admin-token)"
  echo "QM_FILE_GATEWAY_ADMIN_TOKEN_B64=$(b64 gateway-admin-token)"
  cat deploy/secrets/receipts.env deploy/secrets/gateway.env
} > deploy/secrets/fly.secrets
fly secrets import -a <app> --stage < deploy/secrets/fly.secrets && rm deploy/secrets/fly.secrets
```

At boot, the supervisor:
1. decodes each `QM_FILE_<NAME>_B64` into `/run/qm-secrets/<name>` with mode 0400, where the name is lower-cased with `_` turned into `-`;
2. removes those variables from the services' environment;
3. gives each keystore and password variable only to the service that owns it.

The file paths are already set in `deploy/fly.toml` `[env]`.

## 4. Backend on Fly.io

### 4.1 Edit `deploy/fly.toml` (once)
- Set `app`.
- Set `QM_PUBLIC_URL` to `https://<app>.fly.dev`.
- Set `QM_CORS_ORIGINS`, `QM_GATEWAY_CORS_ORIGINS` and `QM_ROOT_REDIRECT` to your Vercel production URL. If you know it, add the preview URL pattern's exact origin too.
- Set `primary_region` (§4.2).

### 4.2 Create the app, measure the region, create the volume
```bash
fly apps create <app>
# RPC latency from candidate regions (one throwaway machine each; takes about 20 s):
for r in sin hkg nrt fra iad; do
  echo -n "$r "; fly machine run curlimages/curl:8.11.1 -a <app> --region $r --rm --restart no -- \
    curl -so /dev/null -w '%{time_total}\n' -X POST -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' https://rpc-test.qday.info 2>/dev/null | tail -1
done
fly volumes create qm_data -a <app> --region <best> --size 3 --yes
```

### 4.3 Secrets
Follow §3.4. `--stage` means nothing restarts yet.

### 4.4 Deploy
```bash
fly deploy . --config deploy/fly.toml --dockerfile deploy/Dockerfile -a <app>
fly logs -a <app>          # watch the boot order: lines are prefixed [facilitator] [vendors] … [supervisor]
```

### 4.5 Upload the vault and the sandbox root, then restart
The signer won't start until the vault exists. It keeps restarting with backoff; that is expected on the first deploy.

```bash
fly ssh console -a <app> -C "mkdir -p /data/vault"
fly ssh sftp shell -a <app>
  » put deploy/secrets/vault/agents.vault.json /data/vault/agents.vault.json
  » put deploy/secrets/sandbox-root-44005.json /data/sandbox-root-44005.json      # §4.6
fly machine restart -a <app>     # the supervisor chowns /data and starts the signer
```

### 4.6 Sandbox root (judge sandbox)
This is signed off-chain by qm-cfo and does not broadcast. Run the gateway's bootstrap locally (`services/gateway/HANDOFF.md`; check its current flags), with:
- the issuer = the vault's `sandbox` address;
- the output file = `deploy/secrets/sandbox-root-44005.json`.

Then upload the file (§4.5). The treasury must hold enough tUSD8. The root's daily period (0.5 tUSD8) bounds the worst case on chain.

### 4.7 Verify, then go live
```bash
bash scripts/healthcheck.sh --base https://<app>.fly.dev
curl -s https://<app>.fly.dev/facilitator/supported
```

Leave `QM_GATEWAY_LIVE` and `QM_WATCHTOWER_LIVE` at `0` until every check is green. Then decide, as the owner:
```bash
fly secrets set -a <app> QM_GATEWAY_LIVE=1 QM_WATCHTOWER_LIVE=1   # overrides [env]; restarts the machine
```

## 5. Console on Vercel
1. In the Vercel dashboard, go to **Add New → Project** and import the GitHub repo. Then set:
   - Framework: **Next.js**.
   - **Root Directory: `apps/console`**. Keep "Include files outside the root directory" on, because the console imports workspace packages.
   - **Node.js 22.x** (Settings → General).
   - Vercel detects pnpm 11 from `packageManager`.
2. Install and build commands: either copy `deploy/vercel/vercel.json` to `apps/console/vercel.json` (that's the console owner's file), or enter its two commands in the dashboard. It also sets three security headers.
3. Environment variables (Production and Preview):

| Name | Value |
|---|---|
| `NEXT_PUBLIC_GATEWAY_URL` | `https://<app>.fly.dev` |
| `NEXT_PUBLIC_WC_PROJECT_ID` | From Reown (§2) |
| `NEXT_PUBLIC_NETWORKS` | `aevum` |
| `NEXT_PUBLIC_REPO_URL` | The public repo URL |
| `NEXT_PUBLIC_VENDOR_TRANSPORT` | `auto` (the default). The browser pays vendors directly, and falls back to the console's `/api/x402-proxy` for an origin on a network or CORS failure. |
| `QM_PROXY_ALLOW` (server, not `NEXT_PUBLIC`) | `https://<app>.fly.dev`: the origins the proxy may reach. The edge serves vendors (`/vendors`) and the facilitator (`/facilitator`) on that one origin, so one entry covers both. |

   **Never set `RELAYER_PRIVATE_KEY`** (the old starter-kit relay route). The console holds no keys.
   The proxy fallback forwards `PAYMENT-SIGNATURE` through a Vercel function. Direct payments with CORS are the main path; test the proxy with a 4-link payment as well (§13).
4. Deploy from the dashboard, or with `vercel --prod` from the repo root after `vercel link`.
5. Put the production domain into Fly's `QM_CORS_ORIGINS` and `QM_ROOT_REDIRECT` (§4.1), then `fly deploy` again.

`NEXT_PUBLIC_*` values are inlined at build time. Changing one needs a redeploy on Vercel.

## 6. Gas and token top-ups

| Key | Pays for | About | Keep at least |
|---|---|---|---|
| Facilitator relayer (`qm-relayer`) | Every `/settle` (eip3009 or erc7710 redeem) | 630k gas × ~1 gwei ≈ **0.00063 tQDAY per settlement**. 1,000 payments ≈ 0.63 tQDAY. | **1 tQDAY** during judging. Alert below 0.05. |
| Guardian (`qm-guardian`) | `quarantineAgent` and other breaker trips | 53k gas ≈ 0.00005 tQDAY each | 0.05 tQDAY |
| Ops (`qm-ops`) | Setup-wizard `handleOps` sponsorship, escrow funding | about 1.5M gas worst case per op ≈ 0.0015 tQDAY | 0.5 tQDAY |
| Treasury (Kernel `0xC193…5A68`) | tUSD8 that agents and sandbox visitors spend | 0.05 tUSD8 per sandbox session; 1 tUSD8 per day budget by default | 5 tUSD8 |

**Check balances:**
- `bash scripts/healthcheck.sh --base https://<app>.fly.dev` prints the relayer's gas and flags it **LOW** below `--min-gas` (default 0.05 tQDAY).
- `curl -s https://<app>.fly.dev/facilitator/health` shows `relayer` and `relayerGasWei`.
- The guardian and ops addresses are not published by any health route, by design. Get them with `pnpm --filter @quartermaster/signer vault list` against the deployment vault, or `cast wallet address --keystore .secrets/keystores/qm-guardian --password-file .secrets/qm-guardian.pw`. Both print an address only.

**Top up**, cheapest first:
1. https://faucet.qday.info gives 5 tQDAY per 24 h per address. It's the easiest option, so do the relayer daily during 12–15 Dec.
2. Discord `/faucet <addr>` gives 1 tQDAY + 5 tUSD8, **once per account**.
3. Transfer from `qm-ops`. Prepared here; **the owner runs it** (legacy tx, as Aevum requires):
   ```bash
   cast send --legacy --rpc-url https://rpc-test.qday.info \
     --keystore .secrets/keystores/qm-ops --password-file .secrets/qm-ops.pw \
     <relayer-address> --value 1ether
   ```

Then append the tx hash and its explorer link (`https://explorer-test.qday.info/tx/<hash>`) to `DEVLOG.md`.

## 7. Monitoring
- `https://<app>.fly.dev/healthz` returns 200 only when every service (the signer included) answers its own `/health`. It returns 503 otherwise, with which one failed. Use it for the uptime monitor.
- Fly's own check uses `/livez`, so one degraded service never pulls the whole API out of routing.
- Run `bash scripts/healthcheck.sh --base https://<app>.fly.dev --watch 60` in a terminal during judging. It prints one line per minute and details only on problems.
- Logs: `fly logs -a <app>`. Each line is JSON with its service prefix. Restarts are logged by `[supervisor] ... "exited; restarting"`.
- **Breaker on the demo treasury (PLAN §8):** the watchtower trips it automatically after 3 refusals in 10 minutes, once `QM_WATCHTOWER_LIVE=1`. The console's kill switch (`POST /api/kill`, admin token) trips it by hand.

## 8. Rotation
Put the new file in `deploy/secrets/`, then rebuild just that line into `fly.secrets` and `fly secrets import`. Fly restarts the machine. Specifics:

| Secret | How | Side effects |
|---|---|---|
| Relayer keystore | Make a new keystore (`cast wallet new`, then import), fund it (§6), replace both `QM_FILE_RELAYER_*` | The signer reads the relayer address at startup, and the machine restart covers that. **Payment leaves with a Redeemer caveat for the old relayer stop verifying.** Agents just sign new leaves. Drain the old relayer only after `pendingSettlements` is 0 on `/facilitator/health`. |
| Receipts keystore | Replace `QM_FILE_RECEIPTS_*` | Old receipts still verify against the **old** signer address. Publish both addresses. |
| Guardian keystore | The new address must be made a guardian of the realm (a treasury `setGuardian` UserOp, owner), then replace `QM_FILE_GUARDIAN_*` | Until `isGuardian` is true, the watchtower warns and actions fail. |
| Signer master password | The vault has no rekey command: build a new vault with the new password (§3.3), upload it and the new `QM_FILE_SIGNER_MASTER_PW_B64` together | The agent keys themselves don't change. |
| Signer token, watchtower tokens, gateway admin token, receipts admin token | Regenerate (§3.2), import all affected files in **one** `fly secrets import` | Both sides restart together. The console admin re-enters the new admin token. |
| DeepSeek key | Revoke it on platform.deepseek.com, then `fly secrets set DEEPSEEK_API_KEY=…` with the value pasted into an interactive prompt or imported from stdin | None |
| An agent key | `vault remove <name>`, then `vault generate`/`import`, re-upload the vault. **Revoke** its delegations on chain (owner). | The tree shows the old grants as revoked. |

After rotating, delete the old local copies. Never commit `deploy/secrets/`; `deploy/.gitignore` and `/.dockerignore` both exclude it.

## 9. Rollback
**Before every deploy during judging, snapshot the volume:**
```bash
fly volumes list -a <app>
fly volumes snapshots create <vol_id>
```

**Backend:**
```bash
fly releases -a <app> --image                 # find the last good image
fly deploy . --config deploy/fly.toml -a <app> --image registry.fly.io/<app>:deployment-<id>
```

**Data:** restore from a snapshot only for real corruption: `fly volumes create qm_data --snapshot-id <id> -a <app> --region <r>`, then destroy the bad volume and restart. What is safe to lose, and what isn't:
- `indexer-*.sqlite` rebuilds itself from the chain.
- `receipts-*.sqlite` rebuilds from the indexer. Receipts get re-signed.
- `facilitator-*.sqlite` is the **settlement idempotency ledger** (EIP-3009 nonces, pending settlements). **Never delete it while settlements are pending.** Reconcile with `authorizationState` and receipts first (CLAUDE.md).
- `vault/` can't be recovered without the qm-* keystores. Keep the local `deploy/secrets/vault` copy.

**Console:** Vercel dashboard → Deployments → the previous production deployment → **Promote to Production**. Or `vercel rollback <deployment-url>`.

## 10. Local stack
```bash
bash scripts/demo-up.sh fork               # own anvil fork (shanghai, 440050), throwaway keys, all health checks
bash scripts/demo-up.sh fork --console     # + the console on http://localhost:13000
bash scripts/demo-up.sh status
bash scripts/demo-up.sh logs fork indexer
bash scripts/demo-up.sh down fork          # keeps volumes; add --wipe to delete them and the throwaway keys
```

### 10.1 What fork mode does
It generates into `deploy/.run/fork/` (gitignored, never printed):
- the facilitator and guardian dev keys, which the services accept on 440050 and 31337 only, funded with 100 tQDAY **on the fork**;
- the vault master password and the signer, watchtower and gateway tokens;
- `deployments-440050.json` for the indexer.

It also generates throwaway agents in the vault: cfo (Kernel owner), guardian, ops, sandbox, growth, research and translator.

The real qm-* keystores are for the Aevum deployment only. A throwaway cfo doesn't own the real Acme treasury, so demo-org approvals and kills can't succeed on the fork. Reads, payments by fresh keys, the tree and health all work.

### 10.2 Ports
Everything binds 127.0.0.1, and nothing uses 8402 or 4100:

| Service | Host port |
|---|---|
| edge | 18080 |
| gateway | 14500 |
| facilitator | 18402 |
| vendors | 14100 |
| indexer | 14400 |
| receipts | 14200 |
| watchtower | 17420 |
| console | 13000 |
| anvil | 18545 |

Change any of them with `QM_PORT_*`. The signer has no host port.

### 10.3 Aevum mode
`QM_DEMO_AEVUM=1 bash scripts/demo-up.sh aevum` uses `deploy/secrets/` (§3) and project `qm-aevum`. Load the vault into the volume once:
```bash
docker run --rm -v qm-aevum_signer-data:/data -v "$PWD/deploy/secrets/vault:/in:ro" --entrypoint sh quartermaster/services:local \
  -c 'mkdir -p /data/vault && cp /in/agents.vault.json /data/vault/'
```

On a Linux host, the container user (uid 1000) must be able to read `deploy/secrets`: `sudo chown -R 1000:1000 deploy/secrets`.

## 11. Railway
> **As deployed (2026-11-21):** service `backend` in project `quartermaster`. Railway never linked a `railway.json` to the
> service, and config files are deprecated from 2026-12-01, so the settings live on the service instance itself:
> `dockerfilePath deploy/Dockerfile` (also `RAILWAY_DOCKERFILE_PATH`), `healthcheckPath /livez` (timeout 300 s),
> `restartPolicyType ON_FAILURE` (max 10). Set them with `railway api` (`serviceInstanceUpdate`) or in the dashboard.
> Paths in `railway variable set` need `MSYS_NO_PATHCONV=1` under Git Bash. Secrets go in with `railway variable set NAME --stdin`.
> Cache mounts in `deploy/Dockerfile` carry the `s/<service-id>-` prefix Railway requires.
This is the same `all` image: the Dockerfile's last stage is the default.
1. Create a project and an empty service, then connect the repo.
2. Under Settings → Config-as-code, set the path to `deploy/railway.json`.
3. Add a **volume** mounted at `/data`.
4. Variables:
   - the same `[env]` block as `deploy/fly.toml`, with `QM_PUBLIC_URL` set to the Railway domain;
   - the `QM_FILE_*_B64` secrets, using the Raw Editor and the `fly.secrets` file contents from §3.4;
   - `DEEPSEEK_API_KEY` and `QM_RECEIPTS_ADMIN_TOKEN`.
5. Railway injects `PORT`, and the edge listens on it.
6. Upload the vault with `railway ssh`, or seed it from a temporary `QM_FILE_*` secret.

## 12. Required code changes
These belong to other agents. None of them block `docker compose up` on a fork; the first two matter for G4.

1. **receipts: `/health` on forks.** This was confirmed with `demo-up fork` on 2026-11-21.
   - **What happens:**
     - Once a receipt is pending, `HttpZkevmClient` sends `zkevm_batchNumber`, `zkevm_virtualBatchNumber` and `zkevm_verifiedBatchNumber`.
     - Anvil answers `-32601 Method not found`.
     - `health.finality.lastError` reads "Couldn't read finality from http://anvil:8545 (the RPC rejected a call: Method not found)".
     - `/health` then returns **503**.
     - Ingest is unaffected (`ingest.lastError: null`).
     - Before the first pending receipt, the loop doesn't call the RPC, so health starts green and turns red later.
   - **Fix, in `services/receipts`:**
     1. `src/api.ts`, `GET /health`: change `const ok = !stale(h.ingest.lastOkAt, 60_000) && !stale(h.finality.lastOkAt, 120_000)` to require finality only off dev chains: `&& (opts.devMode || !stale(h.finality.lastOkAt, 120_000))`. Add `finalityRequired: !opts.devMode` to the body, so the reason stays visible. `opts.devMode` is already `DEV_CHAIN_IDS.has(chainId)` for 440050 and 31337.
     2. Optional, `src/service.ts` `finalityOnce()`: on a dev chain, when the error is JSON-RPC `-32601`, log once ("this RPC has no zkevm_* methods; receipts stay at sequenced"), set `health.finality.lastError` to that plain sentence, and stop the finality loop, instead of retrying every 15 s.
     3. Accept `QM_RECEIPTS_ADMIN_TOKEN_FILE` (path, first line), like every other service. Today the token is env-value only.
   - Until this lands, `demo-up fork` passes `--allow-down receipts` to `scripts/healthcheck.sh`, which prints `WARN` with the reason. It never does this on Aevum.
2. **gateway:** it runs and is healthy in compose. Wiring done, using the names from its `src/config.ts`:
   - `QM_GATEWAY_HOST`/`QM_GATEWAY_PORT` (4500);
   - `QM_{FACILITATOR,VENDORS,INDEXER,RECEIPTS,WATCHTOWER,SIGNER}_URL`;
   - `QM_FACILITATOR_PUBLIC_URL`/`QM_VENDORS_PUBLIC_URL` = `<public>/facilitator` and `<public>/vendors`;
   - `QM_GATEWAY_DB`, `QM_APPROVALS_DB` and `QM_SANDBOX_ROOT_FILE` under `/data`;
   - `QM_FACILITATOR_DB` (its observer opens the facilitator ledger; compose mounts the facilitator volume);
   - `QM_GATEWAY_TRUST_PROXY=1`;
   - `QM_WATCHTOWER_TOKEN_FILE` = the watchtower admin token;
   - `QM_SIGNER_TOKEN_FILE`;
   - `QM_GATEWAY_ADMIN_TOKEN_FILE`.

   Please keep `/api/health` returning 200 when the gateway can serve. Set `QM_TREASURY` explicitly: its default reads `docs/evidence/`, which isn't in the image.
3. **gateway: client IP.** Behind the edge, the visitor's IP is the first `X-Forwarded-For` hop. On Fly that is the client IP, because Fly's proxy sets it, and the edge appends.
4. **console:** use `NEXT_PUBLIC_GATEWAY_URL`, and keep secrets out of `NEXT_PUBLIC_*`. Remove the starter kit's `RELAYER_PRIVATE_KEY` relay route, or keep it disabled in production. Optional: `output: "standalone"` in `next.config.ts` for a smaller console image.
5. **signer `POST /sign-tx`: done (no change needed).** Guardian and ops are non-Kernel-owner keys with allowlists (§3.3). `demo-up` generates only `cfo` as a Kernel owner (`QM_DEMO_KERNEL_OWNERS=cfo`).
6. **vendors / facilitator CORS: done by the lead (no change needed).** Both read `QM_CORS_ORIGINS`, the same variable as the edge. The deploy sets it to the console origin everywhere.
   - The edge stays authoritative: it overwrites `Access-Control-Allow-Origin` with the allowed origin and drops it for any other origin, so the two layers can't disagree.
   - The edge answers preflights, including the `PAYMENT-SIGNATURE` request header.
   - It exposes `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE`, and accepts headers up to 64 KB.
   - The facilitator's watchtower reporting is tracked in the signer HANDOFF.

## 13. Known limits
- **Large x402 headers through Fly's proxy.** erc7710 `PAYMENT-SIGNATURE` headers are about 14 KB at 3 links and about 17 KB at 4 (32 KB at the 8-link maximum). The edge allows 64 KB. Fly's proxy limit is not yet measured: **send a 4-link payment through `https://<app>.fly.dev/vendors/...` before G4.**
- **One machine is a single point of failure.** For Demo Day:
  - keep a recorded backup;
  - take a fresh volume snapshot;
  - rehearse `fly machine restart`, which takes about 60–120 s to green while the vault opens and the indexer catches up.
- **SSE** (`/api/runs/:id/events`): the edge sets no request timeout. Fly's proxy keeps idle connections for about 60 s, so the gateway should send a heartbeat comment at least every 30 s.
