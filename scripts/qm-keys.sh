#!/usr/bin/env bash
# Print forge/cast wallet flags for Quartermaster testnet hot keystores (see CLAUDE.md). Never prints secrets.
# Usage: forge script ... $(bash scripts/qm-keys.sh qm-ops qm-cfo qm-agent-growth)
#        bash scripts/qm-keys.sh --addr qm-ops        → address only
# Locally the keystores live in .secrets/keystores/<name> with .secrets/<name>.pw. On the hosted backend,
# QM_KEYSTORE_DIR points at the supervisor's secrets dir, where QM_FILE_<NAME>_B64 / QM_FILE_<NAME>_PW_B64 land as
# <name> and <name>-pw (e.g. QM_FILE_QM_CFO_B64 → qm-cfo, QM_FILE_QM_CFO_PW_B64 → qm-cfo-pw).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ks() { if [ -n "${QM_KEYSTORE_DIR:-}" ]; then echo "$QM_KEYSTORE_DIR/$1"; else echo "$ROOT/.secrets/keystores/$1"; fi; }
pw() { if [ -n "${QM_KEYSTORE_DIR:-}" ]; then echo "$QM_KEYSTORE_DIR/$1-pw"; else echo "$ROOT/.secrets/$1.pw"; fi; }
if [ "${1:-}" = "--addr" ]; then
  cast wallet address --keystore "$(ks "$2")" --password-file "$(pw "$2")"; exit
fi
for n in "$@"; do
  [ -f "$(ks "$n")" ] || { echo "no keystore $n" >&2; exit 1; }
  # relative to the caller's directory: the repo path may contain spaces, which break word-splitting
  printf -- '--keystore %s --password-file %s ' "$(realpath --relative-to="$PWD" "$(ks "$n")")" "$(realpath --relative-to="$PWD" "$(pw "$n")")"
done
