#!/usr/bin/env bash
# Everything that needs real Aevum transactions, in one go, from the qm-* testnet keystores:
#   G1 gate (deploy + grant/redelegate/pay/trip/revoke), spike S5 (gas + counters), spike S1 (bundler UserOp).
# Needs qm-ops funded (≥ 0.3 tUSD8, ≥ 0.1 tQDAY). Usage: bash scripts/onchain-all.sh
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/g1.sh aevum
bash scripts/s5.sh aevum
bash scripts/s1.sh
echo; echo "All on-chain steps done. Evidence: docs/evidence/G1-44005.md, spikes/S5-aevum-counters/results/, spikes/S1-kernel-userop/s1-44005.log"
