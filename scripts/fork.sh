#!/usr/bin/env bash
# Same as `make fork`, for machines without GNU make: a local copy of Aevum on 127.0.0.1:8555, chain 440050,
# with Aevum's EVM rules (Shanghai). A plain anvil fork defaults to a newer hardfork and hides opcode problems.
set -euo pipefail
exec anvil --fork-url "${AEVUM_RPC:-https://rpc-test.qday.info}" --hardfork shanghai --chain-id 440050 --port "${FORK_PORT:-8555}" "$@"
