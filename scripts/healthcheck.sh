#!/usr/bin/env bash
# Health of a Quartermaster deployment through its edge. Exit 0 = all green, 1 = something is down. Works as an
# uptime monitor (cron / GitHub Actions schedule / any "run a command" monitor) or interactively with --watch.
#
#   bash scripts/healthcheck.sh                                   # local compose stack (http://127.0.0.1:18080)
#   bash scripts/healthcheck.sh --base https://<app>.fly.dev      # the public deployment
#   bash scripts/healthcheck.sh --base … --watch 60               # print one line per minute, forever
#   bash scripts/healthcheck.sh --base … --min-gas 50000000000000000   # warn below 0.05 tQDAY on the relayer
#   --quiet: no output, exit code only.   --console <url>: also check the console's landing page.
#   --allow-down receipts[,…]: report those services as WARN instead of failing (forks only: anvil has no zkevm_*).
#
# Checks: /livez (edge), /healthz (every service behind it, the loopback-only signer included), the public routes
# /facilitator/health (+ relayer gas), /vendors/health and /api/health (when the gateway is deployed).
# Needs curl and node. Prints no addresses and no secrets.
set -uo pipefail
BASE=http://127.0.0.1:18080; WATCH=0; QUIET=0; ALLOW_DOWN=""; MIN_GAS=${QM_MIN_RELAYER_GAS_WEI:-50000000000000000}; CONSOLE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE=${2%/}; shift 2 ;;
    --watch) WATCH=$2; shift 2 ;;
    --min-gas) MIN_GAS=$2; shift 2 ;;
    --console) CONSOLE=${2%/}; shift 2 ;;
    --quiet) QUIET=1; shift ;;
    --allow-down) ALLOW_DOWN=$2; shift 2 ;;
    *) sed -n '2,14p' "$0"; exit 64 ;;
  esac
done

say() { [ $QUIET = 1 ] || printf '%s\n' "$*"; }
get() { curl -s -m 8 -o "$TMP/body" -w '%{http_code}' "$1" 2>/dev/null || echo 000; }
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

once() {
  local fail=0 code
  code=$(get "$BASE/livez")
  if [ "$code" = 200 ]; then say "  ok    edge           $BASE"; else say "  DOWN  edge           $BASE (HTTP $code)"; return 1; fi

  code=$(get "$BASE/healthz")
  if [ "$code" = 000 ]; then say "  DOWN  /healthz       no answer"; fail=1; else
    # one line per service from the aggregate; exit status 1 if any is down
    node -e '
      const h = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      const q = process.argv[2] === "1";
      const allowed = new Set((process.argv[3] ?? "").split(",").filter(Boolean));
      let bad = 0;
      for (const [n, s] of Object.entries(h.services ?? {})) {
        const warn = !s.ok && allowed.has(n);
        if (!s.ok && !warn) bad++;
        const tag = s.ok ? "ok  " : warn ? "WARN" : "DOWN";
        const why = warn ? " (allowed on a fork: anvil has no zkevm_* RPCs; docs/DEPLOY.md §12.1)" : "";
        if (!q) console.log(`  ${tag}  ${n.padEnd(14)} HTTP ${s.status} ${s.ms} ms${s.restarts ? `, ${s.restarts} restarts` : ""}${why}`);
      }
      process.exit(bad ? 1 : 0);
    ' "$TMP/body" "$QUIET" "$ALLOW_DOWN" || fail=1
    HAS_GATEWAY=$(node -e 'const h=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(h.services?.gateway?"1":"0")' "$TMP/body" 2>/dev/null || echo 0)
  fi

  code=$(get "$BASE/facilitator/health")
  if [ "$code" = 200 ]; then
    gas=$(node -e 'const h=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(h.relayerGasWei??""))' "$TMP/body")
    if [ -n "$gas" ] && node -e 'process.exit(BigInt(process.argv[1]) < BigInt(process.argv[2]) ? 0 : 1)' "$gas" "$MIN_GAS"; then
      say "  LOW   relayer gas    $(node -e 'console.log((Number(BigInt(process.argv[1])/10n**12n)/1e6).toFixed(4))' "$gas") tQDAY: top it up (docs/DEPLOY.md §6)"; fail=1
    else
      say "  ok    /facilitator   relayer gas $(node -e 'console.log((Number(BigInt(process.argv[1]||0)/10n**12n)/1e6).toFixed(4))' "$gas") tQDAY"
    fi
  else say "  DOWN  /facilitator   HTTP $code"; fail=1; fi

  code=$(get "$BASE/vendors/health")
  if [ "$code" = 200 ]; then say "  ok    /vendors"; else say "  DOWN  /vendors       HTTP $code"; fail=1; fi

  if [ "${HAS_GATEWAY:-0}" = 1 ]; then
    code=$(get "$BASE/api/health")
    if [ "$code" = 200 ]; then say "  ok    /api"; else say "  DOWN  /api           HTTP $code"; fail=1; fi
  else say "  skip  /api           (no gateway behind this edge)"; fi

  if [ -n "$CONSOLE" ]; then
    code=$(get "$CONSOLE/")
    if [ "${code:0:1}" = 2 ] || [ "${code:0:1}" = 3 ]; then say "  ok    console        $CONSOLE"; else say "  DOWN  console        $CONSOLE (HTTP $code)"; fail=1; fi
  fi
  return $fail
}

if [ "$WATCH" -gt 0 ] 2>/dev/null; then
  while :; do
    if out=$(QUIET=0 once 2>&1); then echo "$(date -u +%FT%TZ) ok"; else echo "$(date -u +%FT%TZ) PROBLEM"; echo "$out" | grep -v '^  ok' ; fi
    sleep "$WATCH"
  done
fi
once
