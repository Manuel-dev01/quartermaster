#!/usr/bin/env bash
# One command for the whole Quartermaster stack in Docker: facilitator, vendors, indexer, receipts, watchtower,
# signer, gateway, the edge proxy and (optionally) the console.
#
#   bash scripts/demo-up.sh fork [--console] [--no-build]   # own anvil fork of Aevum (shanghai, 440050), throwaway keys
#   bash scripts/demo-up.sh aevum [--console] [--no-build]  # Aevum 44005 with the owner's secrets in deploy/secrets/
#   bash scripts/demo-up.sh status [fork|aevum]             # docker compose ps + scripts/healthcheck.sh
#   bash scripts/demo-up.sh logs   [fork|aevum] [service]
#   bash scripts/demo-up.sh down   [fork|aevum] [--wipe]    # --wipe also deletes the volumes (and the fork's throwaway keys)
#
# Fork mode generates its throwaway material into deploy/.run/fork/ (gitignored, never printed): the facilitator
# and guardian dev keys (funded on the fork only), the signer's master password and API token, the watchtower and
# gateway admin tokens, and deployments-440050.json. Agent keys are generated inside the signer's vault.
# Aevum mode never generates keys; it refuses to start unless QM_DEMO_AEVUM=1 and the secret files exist.
#
# Public entry point afterwards: http://localhost:18080 (/api, /vendors, /facilitator, /healthz); console :13000.
# Host ports bind 127.0.0.1 and never use 8402/4100 (the live Aevum facilitator and vendors on this machine).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"

CMD=${1:-}; shift || true
MODE=fork
case "${1:-}" in fork|aevum) MODE=$1; shift ;; esac
[ "$CMD" = fork ] || [ "$CMD" = aevum ] && MODE=$CMD
CONSOLE=0; BUILD=1; WIPE=0; SVC_ARG=""
for a in "$@"; do
  case "$a" in
    --console) CONSOLE=1 ;;
    --no-build) BUILD=0 ;;
    --wipe) WIPE=1 ;;
    -*) echo "unknown flag $a" >&2; exit 64 ;;
    *) SVC_ARG=$a ;;
  esac
done

command -v docker >/dev/null || { echo "Docker isn't installed. Install Docker Desktop (or Docker Engine + Compose v2)." >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "The Docker daemon isn't running. Start Docker Desktop and try again." >&2; exit 1; }

ENVF=deploy/env/$MODE.env
DC=(docker compose -f deploy/docker-compose.yml --env-file "$ENVF" -p "qm-$MODE")
EDGE_PORT=${QM_PORT_EDGE:-18080}
ANVIL_PORT=${QM_PORT_ANVIL:-18545}
HC_ARGS=(--base "http://127.0.0.1:$EDGE_PORT")
# anvil has no zkevm_* RPCs, so receipts' finality poll (and its /health) fails on a fork: reported as WARN, not a failure
[ "$MODE" = fork ] && HC_ARGS+=(--allow-down receipts)
RUN=deploy/.run/fork
CORE=(facilitator vendors indexer receipts watchtower edge signer)
HAS_GATEWAY=0; [ -f services/gateway/src/main.ts ] && HAS_GATEWAY=1

rand_hex() { node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))'; }
# write a secret straight to a file (never echoed). 0644 inside a 0755 dir so the container's uid 1000 can read it
# on Linux hosts too; this is throwaway fork material only.
put() { [ -s "$RUN/$1" ] && return 0; (umask 022; printf '%s\n' "$2" > "$RUN/$1"); }

fork_material() {
  mkdir -p "$RUN"; chmod 755 "$RUN"
  if [ ! -s "$RUN/facilitator.env" ]; then (umask 022; printf 'FACILITATOR_DEV_PRIVATE_KEY=0x%s\n' "$(rand_hex)" > "$RUN/facilitator.env"); fi
  if [ ! -s "$RUN/watchtower.env" ]; then (umask 022; printf 'QM_GUARDIAN_DEV_KEY=0x%s\n' "$(rand_hex)" > "$RUN/watchtower.env"); fi
  put signer-master.pw "$(rand_hex)"
  put signer-token "qmsig_$(rand_hex)"
  put watchtower-token "qmwt_$(rand_hex)"
  put gateway-admin-token "qmgw_$(rand_hex)"
  [ -f "$RUN/gateway.env" ] || : > "$RUN/gateway.env" # add DEEPSEEK_API_KEY=… here for the policy assistant
  node -e '
    const fs = require("node:fs");
    const d = JSON.parse(fs.readFileSync("deployments/44005.json", "utf8"));
    fs.writeFileSync(process.argv[1], JSON.stringify({ ...d, chainId: 440050 }, null, 2) + "\n");
  ' "$RUN/deployments-440050.json"
}

# address of the dev key in an env file, derived inside the image (prints the address only)
dev_address() {
  # Git Bash on Windows rewrites /app-style arguments and needs a C:/… host path for the bind mount
  local host; host=$( (cd "$ROOT/$RUN" && pwd -W) 2>/dev/null || echo "$ROOT/$RUN")
  MSYS_NO_PATHCONV=1 docker run --rm --entrypoint node -w /app/services/facilitator -v "$host:/run/qm:ro" quartermaster/services:local \
    --input-type=module -e '
      import { readFileSync } from "node:fs";
      import { privateKeyToAddress } from "viem/accounts";
      const line = readFileSync(`/run/qm/${process.argv[1]}`, "utf8").trim();
      process.stdout.write(privateKeyToAddress(line.slice(line.indexOf("=") + 1)));
    ' "$1"
}

rpc() { curl -sf -H 'content-type: application/json' --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}" "http://127.0.0.1:$ANVIL_PORT"; }

vault_has() { "${DC[@]}" --profile tools run --rm -T vault-init list 2>/dev/null | awk '{print $1}' | grep -qx "$1"; }

# Fork only: the judge sandbox (console "Try it") needs a root grant signed by the treasury's owner. On Aevum that's
# the owner's qm-cfo key, which nobody else has; on the fork, anvil impersonates the treasury and re-points its
# Kernel's ECDSA validator at the vault's throwaway "cfo" (onUninstall, then onInstall), which then signs the grant
# through the local signer. Nothing here touches the testnet.
ECDSA_VALIDATOR=0x845ADb2C711129d4f3966735eD98a9F09fC4cE57
fork_sandbox() {
  local root="/data/sandbox-root-440050.json"
  "${DC[@]}" exec -T gateway test -s "$root" 2>/dev/null && return 0
  local treasury cfo
  treasury=$(grep -E '^QM_TREASURY=' "$ENVF" | cut -d= -f2 | tr -d '
')
  cfo=$("${DC[@]}" --profile tools run --rm -T vault-init list 2>/dev/null | awk '$1=="cfo"{print $2}')
  [ -n "$treasury" ] && [ -n "$cfo" ] || { echo "couldn't find the treasury or the vault's cfo key; the sandbox stays off" >&2; return 1; }
  local owner=${cfo#0x}; owner=$(printf '%s' "$owner" | tr 'A-F' 'a-f')
  local uninstall="0x8a91b0e3$(printf '%064x' 32)$(printf '%064x' 0)"
  local install="0x6d61fe70$(printf '%064x' 32)$(printf '%064x' 20)${owner}000000000000000000000000"
  rpc anvil_impersonateAccount "[\"$treasury\"]" >/dev/null
  rpc anvil_setBalance "[\"$treasury\",\"0x56BC75E2D63100000\"]" >/dev/null
  for data in "$uninstall" "$install"; do
    rpc eth_sendTransaction "[{\"from\":\"$treasury\",\"to\":\"$ECDSA_VALIDATOR\",\"data\":\"$data\",\"gas\":\"0x30d40\"}]" >/dev/null ||
      { echo "the fork wouldn't let the treasury change its owner; the sandbox stays off" >&2; return 1; }
  done
  rpc anvil_stopImpersonatingAccount "[\"$treasury\"]" >/dev/null
  echo "fork only: the treasury's owner is now the vault's throwaway cfo $cfo"
  MSYS_NO_PATHCONV=1 "${DC[@]}" exec -T -w /app/services/gateway gateway node --import tsx scripts/sandbox-bootstrap.ts --owner-from-signer cfo --out "$root" ||
    { echo "the sandbox root grant couldn't be signed; Try it stays off (the rest of the stack works)" >&2; return 1; }
}

wait_healthy() {
  local deadline=$((SECONDS + ${1:-420}))
  until bash scripts/healthcheck.sh "${HC_ARGS[@]}" --quiet; do
    [ $SECONDS -lt $deadline ] || { echo; bash scripts/healthcheck.sh "${HC_ARGS[@]}" || true; return 1; }
    printf '.'; sleep 5
  done
  echo
}

up() {
  local services=("${CORE[@]}")
  [ $HAS_GATEWAY = 1 ] && services+=(gateway) || echo "note: services/gateway has no src/main.ts yet; starting without the gateway."
  local watch="" s
  for s in "${services[@]}"; do [ "$s" = edge ] || watch+="${watch:+,}$s"; done
  export QM_HEALTH_SERVICES=$watch # what the edge's /healthz reports on
  local profiles=()
  [ "$MODE" = fork ] && profiles+=(--profile anvil)
  [ $CONSOLE = 1 ] && { profiles+=(--profile console); services+=(console); }

  if [ $BUILD = 1 ]; then
    echo "building images (first build takes a few minutes)…"
    local targets=(facilitator)
    [ $HAS_GATEWAY = 1 ] && targets+=(gateway)
    [ $CONSOLE = 1 ] && targets+=(console)
    "${DC[@]}" "${profiles[@]}" build "${targets[@]}"
  fi

  if [ "$MODE" = fork ]; then
    fork_material
    "${DC[@]}" --profile anvil up -d --wait anvil
    for f in facilitator.env watchtower.env; do
      a=$(dev_address "$f")
      rpc anvil_setBalance "[\"$a\",\"0x56BC75E2D63100000\"]" >/dev/null # 100 tQDAY, on the fork only
      echo "funded the throwaway ${f%.env} key on the fork: $a"
    done
    # a fork vault left in Docker by an earlier run (another checkout, or deleted .run files) can't be opened with this
    # checkout's freshly generated master password: say how to start clean instead of failing on the first key
    local vault_out
    vault_out=$("${DC[@]}" --profile tools run --rm -T vault-init list 2>&1 || true) # pipefail would hide a match
    if grep -q "Wrong vault master password" <<<"$vault_out"; then
      echo "An earlier fork stack left a signer vault in Docker (volume qm-fork_signer-data) under a different password." >&2
      echo "It holds only throwaway fork keys. Start clean with: bash scripts/demo-up.sh down fork --wipe" >&2
      exit 1
    fi
    # throwaway agent keys in the signer's vault (only qm-cfo is a Kernel owner on Aevum; QM_DEMO_KERNEL_OWNERS adds more)
    local owners=",${QM_DEMO_KERNEL_OWNERS:-cfo},"
    for n in cfo guardian ops sandbox growth research translator; do
      vault_has "$n" && continue
      if [[ $owners == *",$n,"* ]]; then "${DC[@]}" --profile tools run --rm -T vault-init generate "$n" --kernel-owner
      else "${DC[@]}" --profile tools run --rm -T vault-init generate "$n"; fi
    done
  else
    [ "${QM_DEMO_AEVUM:-}" = 1 ] || { echo "Aevum mode uses the owner's real keys and may broadcast on 44005 when used. Re-run with QM_DEMO_AEVUM=1 to confirm." >&2; exit 1; }
    local need=(relayer.keystore relayer.pw receipts.keystore receipts.pw guardian.keystore guardian.pw signer-master.pw signer-token watchtower-tokens.json signer-watchtower-token watchtower-admin-token gateway-admin-token)
    local miss=(); for f in "${need[@]}"; do [ -s "deploy/secrets/$f" ] || miss+=("$f"); done
    [ ${#miss[@]} = 0 ] || { echo "deploy/secrets/ is missing: ${miss[*]} (see docs/DEPLOY.md §3)" >&2; exit 1; }
  fi

  "${DC[@]}" "${profiles[@]}" up -d --no-build "${services[@]}" # images were built above
  echo "waiting for every health check (the indexer backfills from the deployment block first)…"
  if wait_healthy 600; then
    [ "$MODE" = fork ] && [ $HAS_GATEWAY = 1 ] && { fork_sandbox || true; }
    bash scripts/healthcheck.sh "${HC_ARGS[@]}"
    echo
    echo "Quartermaster ($MODE) is up: edge http://localhost:$EDGE_PORT$([ $CONSOLE = 1 ] && echo ", console http://localhost:${QM_PORT_CONSOLE:-13000}")"
    echo "stop with: bash scripts/demo-up.sh down $MODE"
  else
    echo "Some services aren't healthy yet. Logs: bash scripts/demo-up.sh logs $MODE <service>" >&2
    "${DC[@]}" "${profiles[@]}" ps
    exit 1
  fi
}

case "$CMD" in
  fork|aevum) up ;;
  status)
    "${DC[@]}" --profile anvil --profile console ps
    bash scripts/healthcheck.sh "${HC_ARGS[@]}"
    ;;
  logs) "${DC[@]}" --profile anvil --profile console logs -f --tail 200 ${SVC_ARG:+"$SVC_ARG"} ;;
  down)
    if [ $WIPE = 1 ]; then
      "${DC[@]}" --profile anvil --profile console --profile tools down -v --remove-orphans
      [ "$MODE" = fork ] && rm -rf "$RUN"
      echo "stopped and wiped the $MODE stack"
    else
      "${DC[@]}" --profile anvil --profile console --profile tools down --remove-orphans
      echo "stopped the $MODE stack (volumes kept; --wipe deletes them)"
    fi
    ;;
  *) sed -n '2,16p' "$0"; exit 64 ;;
esac
