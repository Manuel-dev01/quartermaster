#!/usr/bin/env bash
# Spike S5 on a chain: gas + zkEVM counter acceptance (3-link redemption, 1,000 keccaks, WOTS+ verify),
# a forced post-revoke redemption, and keccak-count probes. Usage: bash scripts/s5.sh fork|aevum
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
NET=${1:-fork}
if [ "$NET" = aevum ]; then RPC=https://rpc-test.qday.info; CHAIN=44005; else RPC=${FORK_RPC:-http://127.0.0.1:8555}; CHAIN=440050; fi
OPS=$(bash scripts/qm-keys.sh --addr qm-ops)
[ "$NET" = fork ] && bash scripts/fork-deal.sh "$OPS" 1 >/dev/null
cd spikes/S5-aevum-counters; mkdir -p results
K="$(bash ../../scripts/qm-keys.sh qm-ops)"
echo "== S5 script ($NET)"
forge script script/S5Aevum.s.sol --rpc-url "$RPC" --broadcast --legacy --slow --timeout 180 $K --sender "$OPS" > results/s5-$CHAIN.log 2>&1 \
  || { tail -25 results/s5-$CHAIN.log; exit 1; }
J=results/s5-$CHAIN.json
echo "== forced redemption after revoke (must revert)"
cast send "$(jq -r .delegationManager $J)" "$(jq -r .blockedRedeemCalldata $J)" --gas-limit 600000 --legacy --rpc-url "$RPC" $K --json \
  | jq '{transactionHash, status, gasUsed}' > results/s5-$CHAIN-blocked.json || true
cat results/s5-$CHAIN-blocked.json
echo "== keccak probes (an un-mined probe means that size is over the counter limit)"
: > results/s5-$CHAIN-probes.txt
for n in 2500 5000 10000; do
  if r=$(timeout 150 cast send "$(jq -r .keccakLoop $J)" "run(uint256)" $n --gas-limit 2500000 --legacy --rpc-url "$RPC" $K --json 2>&1); then
    echo "$n $(echo "$r" | jq -r '.transactionHash + " status=" + .status + " gas=" + .gasUsed')" | tee -a results/s5-$CHAIN-probes.txt
  else echo "$n NOT MINED or rejected: $(echo "$r" | tail -1 | cut -c1-160)" | tee -a results/s5-$CHAIN-probes.txt; break; fi
done
node report.mjs $CHAIN > results/s5-$CHAIN-report.md; cat results/s5-$CHAIN-report.md
