#!/usr/bin/env bash
# A disposable local stack on an Aevum fork: anvil (--hardfork shanghai, chain 440050), the facilitator with a
# throwaway relayer key (generated here, never printed, funded on the fork only) and the vendors service.
#
#   bash scripts/fork-stack.sh up   <offset>    # anvil :8560+offset, facilitator :8400+offset, vendors :4100+offset
#   bash scripts/fork-stack.sh down <offset>
#
# offset must be 1..99 (0 is reserved: :8402 / :4100 are the live Aevum facilitator and vendors).
# Logs: contracts/cache/fork-stack-<offset>/. Prints the URLs to export.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
CMD=${1:-}; OFF=${2:-}
[[ "$CMD" =~ ^(up|down)$ && "$OFF" =~ ^[0-9]+$ && "$OFF" -ge 1 && "$OFF" -le 99 ]] || { echo "usage: fork-stack.sh up|down <offset 1..99>"; exit 1; }
AP=$((8560 + OFF)); FP=$((8400 + OFF)); VP=$((4100 + OFF))
LOGS=contracts/cache/fork-stack-$OFF; mkdir -p "$LOGS"

freeports() { # stop whatever listens on this stack's ports (Windows: background node/anvil outlive their shells)
  if command -v powershell >/dev/null 2>&1; then
    powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort $AP,$FP,$VP -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id \$_.OwningProcess -Force -ErrorAction SilentlyContinue }" >/dev/null 2>&1 || true
  else
    for p in $AP $FP $VP; do fuser -k "$p/tcp" >/dev/null 2>&1 || true; done
  fi
}

if [ "$CMD" = down ]; then freeports; echo "fork stack $OFF stopped"; exit 0; fi

freeports
nohup anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050 --port "$AP" --silent > "$LOGS/anvil.log" 2>&1 &
F=http://127.0.0.1:$AP
for _ in $(seq 1 60); do [ "$(cast chain-id --rpc-url "$F" 2>/dev/null)" = 440050 ] && break; sleep 1; done
[ "$(cast chain-id --rpc-url "$F" 2>/dev/null)" = 440050 ] || { echo "anvil didn't start (see $LOGS/anvil.log)"; exit 1; }
KEY=$(cast wallet new --json | jq -r '.[0].private_key')
RELAYER=$(cast wallet address --private-key "$KEY")
cast rpc anvil_setBalance "$RELAYER" 0x56BC75E2D63100000 --rpc-url "$F" >/dev/null
rm -f "$LOGS"/facilitator.sqlite*
(cd services/facilitator && QM_RPC_URL=$F FACILITATOR_DEV_PRIVATE_KEY="$KEY" QM_FACILITATOR_DB="$ROOT/$LOGS/facilitator.sqlite" PORT=$FP \
  nohup npx tsx src/main.ts > "$ROOT/$LOGS/facilitator.log" 2>&1 &)
unset KEY
(cd services/vendors && QM_FACILITATOR_URL=http://127.0.0.1:$FP QM_VENDORS_PORT=$VP QM_VENDORS_PUBLIC_URL=http://127.0.0.1:$VP \
  nohup npx tsx src/main.ts > "$ROOT/$LOGS/vendors.log" 2>&1 &)
for _ in $(seq 1 90); do curl -sf "http://127.0.0.1:$FP/health" >/dev/null && curl -sf "http://127.0.0.1:$VP/health" >/dev/null && break; sleep 1; done
curl -sf "http://127.0.0.1:$FP/health" >/dev/null || { echo "facilitator didn't start (see $LOGS/facilitator.log)"; exit 1; }
curl -sf "http://127.0.0.1:$VP/health" >/dev/null || { echo "vendors didn't start (see $LOGS/vendors.log)"; exit 1; }
echo "fork stack $OFF up (relayer $RELAYER)"
echo "export QM_RPC_URL=$F QM_FACILITATOR_URL=http://127.0.0.1:$FP QM_VENDORS_URL=http://127.0.0.1:$VP"
