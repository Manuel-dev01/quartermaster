#!/usr/bin/env bash
# Spike S1 on Aevum: one real Kernel v3.1 UserOp (deploy + tUSD8 transfer) through https://bundler.qday.info.
# Starts the ZeroDev client, funds the fresh Kernel from qm-ops, and waits for the receipt.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
RPC=https://rpc-test.qday.info; TUSD8=0x456569838f1d43009A91ebA4263147Afd7233483
LOG=spikes/S1-kernel-userop/s1-44005.log; : > "$LOG"
(cd spikes/S1-kernel-userop && npx tsx src/userop.ts aevum >> "../../$LOG" 2>&1) & PID=$!
for i in $(seq 1 60); do K=$(grep -oE "counterfactual\): 0x[0-9a-fA-F]{40}" "$LOG" | grep -oE "0x[0-9a-fA-F]{40}" || true); [ -n "$K" ] && break; sleep 2; done
[ -n "${K:-}" ] || { echo "S1 client didn't start:"; cat "$LOG"; kill $PID 2>/dev/null; exit 1; }
echo "funding Kernel $K from qm-ops"
KEYS="$(bash scripts/qm-keys.sh qm-ops)"
cast send "$K" --value 0.003ether --legacy --rpc-url $RPC $KEYS >/dev/null
cast send $TUSD8 "transfer(address,uint256)" "$K" 1000 --legacy --rpc-url $RPC $KEYS >/dev/null
wait $PID; cat "$LOG"
