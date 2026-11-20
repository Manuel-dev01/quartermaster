#!/usr/bin/env bash
# Phase 2 (gate G2, contracts side): ERC-8004 Identity/Reputation/Validation registries on Aevum, the
# VerifiedPayeeRegistry + EngagementEscrow wired to them, the demo agents registered with proven payout wallets,
# Acme's reviewer feedback, and the cached payee scores. Then checks the result on-chain.
# Usage: bash scripts/phase2-registries.sh fork    (local fork; FORK_RPC, default http://127.0.0.1:8555)
#        bash scripts/phase2-registries.sh aevum   (real testnet; needs qm-ops with ≥ 0.03 tQDAY)
# Signs with the qm-* testnet keystores in .secrets/ (see scripts/qm-keys.sh). Prints no secrets.
# Idempotent: rerunning keeps deployed registries, registered agents, bound wallets and given feedback.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
NET=${1:-fork}
case "$NET" in
  fork)  RPC=${FORK_RPC:-http://127.0.0.1:8555}; CHAIN=440050 ;;
  aevum) RPC=https://rpc-test.qday.info; CHAIN=44005 ;;
  *) echo "usage: phase2-registries.sh fork|aevum"; exit 1 ;;
esac
[ "$(cast chain-id --rpc-url "$RPC")" = "$CHAIN" ] || { echo "RPC $RPC is not chain $CHAIN (for fork, start: bash scripts/fork.sh)"; exit 1; }
[ -d contracts/node_modules/@openzeppelin/contracts-upgradeable ] || {
  echo "OpenZeppelin 5.4 for the ERC-8004 build is missing. Run: (cd contracts && npm ci)"; exit 1; }
# The registries build in their own Foundry profile (solc 0.8.24 + viaIR + OZ 5.4) into contracts/out/erc8004.
(cd contracts && FOUNDRY_PROFILE=erc8004 forge build >/dev/null 2>&1) || {
  echo "Building the ERC-8004 registries failed. Run: (cd contracts && FOUNDRY_PROFILE=erc8004 forge build)"; exit 1; }
[ -f "deployments/$CHAIN.json" ] && jq -e .KernelDelegationManager "deployments/$CHAIN.json" >/dev/null || {
  echo "deployments/$CHAIN.json has no Phase 1 deployment yet. Run scripts/g1.sh $NET first."; exit 1; }

addr() { bash scripts/qm-keys.sh --addr "$1"; }
export QM_OPS=$(addr qm-ops) QM_CFO=$(addr qm-cfo) \
  QM_VENDOR_MARKETDATA=$(addr qm-vendor-marketdata) QM_VENDOR_WEBRESEARCH=$(addr qm-vendor-webresearch) \
  QM_VENDOR_TRANSLATOR=$(addr qm-vendor-translator) QM_VENDOR_SHADY=$(addr qm-vendor-shadydata) \
  QM_COMMIT=$(git rev-parse --short HEAD)
# Acme's payout wallet = the G1 treasury (Kernel v3.1, root signer qm-cfo). The fork inherits it from Aevum.
if [ -z "${QM_ACME_WALLET:-}" ] && [ -f docs/evidence/g1-44005-a.json ]; then
  QM_ACME_WALLET=$(jq -r .treasury docs/evidence/g1-44005-a.json)
fi
export QM_ACME_WALLET=${QM_ACME_WALLET:-0x0000000000000000000000000000000000000000}
if [ "$NET" = fork ]; then FORK_RPC=$RPC bash scripts/fork-deal.sh "$QM_OPS" 1 >/dev/null; fi

bal_q=$(cast balance "$QM_OPS" --rpc-url "$RPC")
echo "qm-ops $QM_OPS: $(cast from-wei "$bal_q") tQDAY"
if [ "$(cast to-unit "$bal_q" gwei | cut -d. -f1)" -lt 30000000 ]; then
  echo "qm-ops needs at least 0.03 tQDAY for the registry deploy and registrations. Fund it and rerun."; exit 2
fi

FS="--rpc-url $RPC --broadcast --legacy --slow --sender $QM_OPS"
cd contracts
LOG=cache/phase2-$CHAIN.log; mkdir -p cache; : > "$LOG"
step() { # step <title> <forge args…>: run a forge script, fail fast with its log
  local title=$1; shift
  echo "== $title"
  if ! forge script "$@" $FS >> "$LOG" 2>&1; then echo "FAILED: $title. Last lines of $LOG:"; tail -25 "$LOG"; exit 1; fi
}
step "ERC-8004 registries + VerifiedPayeeRegistry + EngagementEscrow" script/DeployERC8004.s.sol \
  $(bash ../scripts/qm-keys.sh qm-ops)
grep -E "^\s+(deployed|kept)" "$LOG" | sed 's/^ */   /'
step "agents, wallet proofs, reviewer feedback, payee scores" script/RegisterAgents.s.sol \
  $(bash ../scripts/qm-keys.sh qm-ops qm-cfo qm-vendor-marketdata qm-vendor-webresearch qm-vendor-translator qm-vendor-shadydata)
grep -E "^\s+(registered|kept |wallet|feedback|QM_ACME|Kernel)" "$LOG" | sed 's/^ */   /'
cd ..

# On-chain check: what the payment path will see (VerifiedPayeeEnforcer MODE_ERC8004, bar 70, ≥ 1 review).
D=deployments/$CHAIN.json; A=deployments/$CHAIN.agents.json
ID=$(jq -r .ERC8004IdentityRegistry "$D"); PR=$(jq -r .VerifiedPayeeRegistry "$D")
echo "== on-chain check (identity $ID, payee registry $PR)"
fail=0
for k in acme marketdata webresearch translator shadydata; do
  id=$(jq -r ".$k.agentId" "$A"); want=$(jq -r ".$k.wallet" "$A")
  owner=$(cast call "$ID" "ownerOf(uint256)(address)" "$id" --rpc-url "$RPC")
  wallet=$(cast call "$ID" "getAgentWallet(uint256)(address)" "$id" --rpc-url "$RPC")
  ok=$(cast call "$PR" "isVerified(address,uint256,uint8,uint64,uint40)(bool)" "$wallet" "$id" 70 1 0 --rpc-url "$RPC")
  expect=true; { [ "$k" = shadydata ] || [ "$k" = acme ]; } && expect=false
  status=ok
  if [ "${owner,,}" != "${QM_OPS,,}" ] || [ "${wallet,,}" != "${want,,}" ] || [ "$ok" != "$expect" ]; then status=MISMATCH; fail=1; fi
  printf '   %-12s agent %-3s wallet %s verified=%-5s (expected %s) %s\n' "$k" "$id" "$wallet" "$ok" "$expect" "$status"
done
[ "$fail" = 0 ] || { echo "On-chain state doesn't match $A. See $ROOT/contracts/$LOG."; exit 1; }
echo "Done. Addresses: $D; agents: $A; log: contracts/$LOG"
