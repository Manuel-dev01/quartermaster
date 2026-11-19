#!/usr/bin/env bash
# Gate G1, end to end: deploy (CREATE2) → treasury → grant → redelegate → PAY1 → BLOCKED1 (lookalike payee)
# → guardian trip → BLOCKED2 → PAY2 (sibling branch) → CFO revoke → BLOCKED3 → evidence report.
# Usage: bash scripts/g1.sh fork     (local scripts/fork.sh; funds itself with anvil cheats)
#        bash scripts/g1.sh aevum    (real testnet; needs qm-ops funded: ≥ 0.25 tUSD8, ≥ 0.05 tQDAY)
# Signs with the qm-* testnet keystores in .secrets/ (see scripts/qm-keys.sh). Prints no secrets.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
NET=${1:-fork}
case "$NET" in
  fork)  RPC=${FORK_RPC:-http://127.0.0.1:8555}; CHAIN=440050 ;;
  aevum) RPC=https://rpc-test.qday.info; CHAIN=44005 ;;
  *) echo "usage: g1.sh fork|aevum"; exit 1 ;;
esac
[ "$(cast chain-id --rpc-url "$RPC")" = "$CHAIN" ] || { echo "RPC $RPC is not chain $CHAIN (for fork, start: bash scripts/fork.sh)"; exit 1; }
addr() { bash scripts/qm-keys.sh --addr "$1"; }
export QM_OPS=$(addr qm-ops) QM_CFO=$(addr qm-cfo) QM_GROWTH=$(addr qm-agent-growth) QM_RESEARCH=$(addr qm-agent-research) \
  QM_TRANSLATOR=$(addr qm-agent-translator) QM_RELAYER=$(addr qm-relayer) QM_GUARDIAN=$(addr qm-guardian) \
  QM_VENDOR_MARKETDATA=$(addr qm-vendor-marketdata) QM_VENDOR_WEBRESEARCH=$(addr qm-vendor-webresearch) \
  QM_VENDOR_SHADY=$(addr qm-vendor-shadydata) QM_COMMIT=$(git rev-parse --short HEAD)
TUSD8=0x456569838f1d43009A91ebA4263147Afd7233483
if [ "$NET" = fork ]; then bash scripts/fork-deal.sh "$QM_OPS" 5 >/dev/null; fi

bal_q=$(cast balance "$QM_OPS" --rpc-url "$RPC"); bal_u=$(cast call $TUSD8 "balanceOf(address)(uint256)" "$QM_OPS" --rpc-url "$RPC" | awk '{print $1}')
echo "qm-ops $QM_OPS: $(cast from-wei "$bal_q") tQDAY, $(awk -v u="$bal_u" 'BEGIN{printf "%.6f", u/1e6}') tUSD8"
if [ "$bal_u" -lt 250000 ] || [ "$(cast to-unit "$bal_q" gwei | cut -d. -f1)" -lt 50000000 ]; then
  echo "qm-ops needs at least 0.25 tUSD8 and 0.05 tQDAY. Fund it (Discord /faucet $QM_OPS) and rerun."; exit 2
fi

FS="--rpc-url $RPC --broadcast --legacy --slow --sender $QM_OPS"
cd contracts
KEYS="$(bash ../scripts/qm-keys.sh qm-ops qm-cfo qm-agent-growth qm-agent-research qm-agent-translator qm-relayer qm-guardian)"
LOG=cache/g1-$CHAIN.log; mkdir -p cache; : > "$LOG"
step() { # step <title> <forge args…>: run a forge script, fail fast with its log
  local title=$1; shift
  echo "== $title"
  if ! forge script "$@" $FS >> "$LOG" 2>&1; then echo "FAILED: $title. Last lines of $LOG:"; tail -25 "$LOG"; exit 1; fi
}
step "deploy (CREATE2 via Arachnid deployer)" script/DeployQuartermaster.s.sol $(bash ../scripts/qm-keys.sh qm-ops)
grep -E "^\s+(deployed|kept)" "$LOG" | sed 's/^/   /' | head -20
forced() { # send a transaction that must revert on-chain, record it
  local name=$1 cd; cd=$(jq -r ".$name" "../docs/evidence/g1-$CHAIN-$2.json")
  local dm; dm=$(jq -r .KernelDelegationManager "../deployments/$CHAIN.json")
  cast send "$dm" "$cd" --gas-limit 900000 --legacy --rpc-url "$RPC" $(bash ../scripts/qm-keys.sh qm-relayer) --json 2>/dev/null \
    | jq '{transactionHash, status, gasUsed, blockNumber}' > "../docs/evidence/g1-$CHAIN-$name.receipt.json" || true
  echo "   $name: $(jq -r '.transactionHash + " status=" + .status' "../docs/evidence/g1-$CHAIN-$name.receipt.json") (status 0x0 = refused on-chain, as intended)"
}
step "phase A: treasury, executor, guardian, grants, PAY1" script/G1.s.sol --sig 'phaseA()' $KEYS
forced blocked1 a
step "phase B: guardian trips the Research branch" script/G1.s.sol --sig 'phaseB()' $KEYS
forced blocked2 b
step "phase C: PAY2 on the sibling branch, CFO revokes the root" script/G1.s.sol --sig 'phaseC()' $KEYS
forced blocked3 c
cd ..; node scripts/g1-report.mjs "$CHAIN"
