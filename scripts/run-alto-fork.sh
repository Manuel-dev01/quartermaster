#!/usr/bin/env bash
# Local Alto bundler (ERC-4337, EntryPoint v0.7) against `scripts/fork.sh` ONLY. Executor/utility keys are anvil's
# public test accounts #1/#2, derived at runtime from anvil's published mnemonic; they're worthless off localhost.
# Alto is GPL-3.0: a dev tool we run, never bundled into Quartermaster.
set -euo pipefail
FORK_RPC=${FORK_RPC:-http://127.0.0.1:8555}
[ "$(cast chain-id --rpc-url "$FORK_RPC")" = "440050" ] || { echo "Refusing: $FORK_RPC is not the local fork."; exit 1; }
M="test test test test test test test test test test test junk"
EXEC=$(cast wallet private-key --mnemonic "$M" --mnemonic-index 1)
UTIL=$(cast wallet private-key --mnemonic "$M" --mnemonic-index 2)
cd "$(dirname "$0")/../spikes/S1-kernel-userop"
exec npx alto --entrypoints 0x0000000071727De22E5E9d8BAf0edAc6f37da032 --rpc-url "$FORK_RPC" --port 4337 \
  --executor-private-keys "$EXEC" --utility-private-key "$UTIL" --safe-mode false --legacy-transactions true \
  --deploy-simulations-contract true --log-level info
