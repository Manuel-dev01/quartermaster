#!/usr/bin/env bash
# Same as `make deal`: on `scripts/fork.sh` only, give TO some tUSD8 (default 100) and 10 tQDAY for gas.
# Usage: scripts/fork-deal.sh 0xRecipient [amount]
set -euo pipefail
TO=${1:?usage: fork-deal.sh 0xRecipient [amount]}; AMOUNT=${2:-100}
FORK_RPC=${FORK_RPC:-http://127.0.0.1:8555}
TUSD8=0x456569838f1d43009A91ebA4263147Afd7233483
MM=0x4d4b7031D35B74215bebe33F6AF6e682Ea99d0b1
[ "$(cast chain-id --rpc-url "$FORK_RPC")" = "440050" ] || { echo "Refusing: $FORK_RPC is not the local fork (chain 440050)."; exit 1; }
cast rpc anvil_setBalance "$TO" 0x8ac7230489e80000 --rpc-url "$FORK_RPC" >/dev/null
cast rpc anvil_impersonateAccount "$MM" --rpc-url "$FORK_RPC" >/dev/null
cast rpc anvil_setBalance "$MM" 0x56BC75E2D63100000 --rpc-url "$FORK_RPC" >/dev/null
cast send "$TUSD8" "configureMinter(address,uint256)" "$MM" 1000000000000000 --from "$MM" --unlocked --rpc-url "$FORK_RPC" >/dev/null
cast send "$TUSD8" "mint(address,uint256)" "$TO" "$(cast parse-units "$AMOUNT" 6)" --from "$MM" --unlocked --rpc-url "$FORK_RPC" >/dev/null
echo "tUSD8 balance of $TO: $(cast call "$TUSD8" 'balanceOf(address)(uint256)' "$TO" --rpc-url "$FORK_RPC")"
