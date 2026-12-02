#!/usr/bin/env bash
# Owner-run: give the hosted backend the qm-* testnet keystores that live showcase and red-team runs sign with,
# so "Run it live" works on the hosted demo without this laptop. Run from the repo root, logged in to the Railway CLI:
#     bash scripts/railway-run-keys.sh
# What it sets on service "backend" (values are piped from disk, never printed):
#   QM_FILE_QM_<NAME>_B64 / QM_FILE_QM_<NAME>_PW_B64  → the supervisor writes /run/qm-secrets/qm-<name>{,-pw} (0400)
#   QM_KEYSTORE_DIR=/run/qm-secrets                    → scripts/qm-keys.sh reads keystores there
#   QM_GATEWAY_PUBLIC_SHOWCASE=1                       → anyone may start a live showcase run, capped at 8 a day
#                                                        (2 per network); the admin token bypasses the cap
# Keys: qm-cfo (already in the signer vault as "cfo"), qm-agent-growth/-research/-translator (gas only, no tUSD8),
# qm-guardian (already on Railway as the watchtower key) and qm-ops (red-team runs top up gas from it).
# Then it redeploys once. Undo: delete those variables in Railway and redeploy.
set -euo pipefail
export MSYS_NO_PATHCONV=1 # Git Bash on Windows would rewrite /run/qm-secrets into a Windows path
cd "$(dirname "$0")/.."
command -v railway >/dev/null || { echo "Install the Railway CLI and run 'railway login' first." >&2; exit 1; }
KEYS=(qm-cfo qm-agent-growth qm-agent-research qm-agent-translator qm-guardian qm-ops)
for n in "${KEYS[@]}"; do
  [ -f ".secrets/keystores/$n" ] && [ -f ".secrets/$n.pw" ] || { echo "Missing .secrets/keystores/$n or .secrets/$n.pw" >&2; exit 1; }
done
for n in "${KEYS[@]}"; do
  v=$(echo "$n" | tr 'a-z-' 'A-Z_')
  base64 -w0 ".secrets/keystores/$n" | railway variable set "QM_FILE_${v}_B64" --stdin --service backend --skip-deploys >/dev/null
  base64 -w0 ".secrets/$n.pw" | railway variable set "QM_FILE_${v}_PW_B64" --stdin --service backend --skip-deploys >/dev/null
  echo "set $n"
done
railway variable set QM_KEYSTORE_DIR=/run/qm-secrets QM_GATEWAY_PUBLIC_SHOWCASE=1 --service backend --skip-deploys >/dev/null
echo "set QM_KEYSTORE_DIR, QM_GATEWAY_PUBLIC_SHOWCASE"
railway redeploy --service backend --yes >/dev/null && echo "redeploy started: check /healthz in about 3 minutes"
