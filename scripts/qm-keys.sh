#!/usr/bin/env bash
# Print forge/cast wallet flags for Quartermaster testnet hot keystores (see CLAUDE.md). Never prints secrets.
# Usage: forge script ... $(bash scripts/qm-keys.sh qm-ops qm-cfo qm-agent-growth)
#        bash scripts/qm-keys.sh --addr qm-ops        → address only
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ "${1:-}" = "--addr" ]; then
  cast wallet address --keystore "$ROOT/.secrets/keystores/$2" --password-file "$ROOT/.secrets/$2.pw"; exit
fi
for n in "$@"; do
  [ -f "$ROOT/.secrets/keystores/$n" ] || { echo "no keystore $n" >&2; exit 1; }
  # relative to the caller's directory: the repo path may contain spaces, which break word-splitting
  printf -- '--keystore %s --password-file %s ' "$(realpath --relative-to="$PWD" "$ROOT/.secrets/keystores/$n")"     "$(realpath --relative-to="$PWD" "$ROOT/.secrets/$n.pw")"
done
