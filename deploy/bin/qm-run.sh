#!/bin/sh
# Container entrypoint: run one Quartermaster service in the foreground, as PID 1's only child.
#
#   qm-run.sh <service> [args...]     service = facilitator | vendors | indexer | receipts | signer | watchtower | gateway | ...
#   qm-run.sh vault <cmd> [args...]   the signer's offline vault CLI (init, list, generate, import, token)
#   qm-run.sh all                     every service under deploy/supervisor.mjs (Fly / Railway single machine)
#
# The command comes from the package's own "start" script, so this file doesn't drift from services/*/package.json:
# "tsx src/main.ts" runs in-process as "node --import tsx src/main.ts"; "node src/main.ts" runs as is (Node ≥ 22.18
# strips the types natively). Secrets are passed by path (env *_FILE / *_KEYSTORE variables); nothing here reads them.
set -eu
APP=/app
SVC=${1:-}
[ -n "$SVC" ] || { echo "usage: qm-run.sh <service>|vault|all [args...]" >&2; exit 64; }
shift

case "$SVC" in
  all)
    exec node "$APP/deploy/supervisor.mjs" "$@"
    ;;
  vault)
    cd "$APP/services/signer"
    exec node --import tsx src/cli.ts "$@"
    ;;
esac

DIR="$APP/services/$SVC"
[ -f "$DIR/package.json" ] || { echo "qm-run: no service named '$SVC' (missing $DIR/package.json)" >&2; exit 64; }
cd "$DIR"
START=$(node -p 'require("./package.json").scripts?.start ?? ""')
case "$START" in
  "tsx "*)  CMD="node --import tsx ${START#tsx }" ;;
  "node "*) CMD="$START" ;;
  "")       echo "qm-run: services/$SVC has no start script" >&2; exit 64 ;;
  *)        echo "qm-run: services/$SVC start script isn't 'tsx …' or 'node …': $START" >&2; exit 64 ;;
esac
# shellcheck disable=SC2086 # word splitting of the start script is intended
exec $CMD "$@"
