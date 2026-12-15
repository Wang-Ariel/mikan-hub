#!/usr/bin/env bash
# Run as a separate process: errors in any probe (including setup) must reach rollback.
set -euo pipefail
HOST="$1"
OPT_DIR="$2"
shift 2
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PY=''
for cand in python3 python; do
  if "$cand" -B -c 'import sys; assert sys.version_info.major == 3' >/dev/null 2>&1; then
    PY="$cand"; break
  fi
done
[ -n "$PY" ] || exit 1
SMOKE="$(ssh "$@" "$HOST" "python3 -B '${OPT_DIR}/scripts/deploy_helpers.py' smoke-env '${OPT_DIR}/.env'")"
field() {
  printf '%s' "$SMOKE" | "$PY" -B -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1"
}
ENABLE_IMMICH="$(field ENABLE_IMMICH)"
ENABLE_ARTIFACT_HOST="$(field ENABLE_ARTIFACT_HOST)"
RELAY_URL="${RELAY_URL:-$(field APP_URL)}"
PHOTOS_URL="${PHOTOS_URL:-$(field PHOTOS_PUBLIC_URL)}"
export RELAY_URL PHOTOS_URL ENABLE_IMMICH ENABLE_ARTIFACT_HOST
bash "$ROOT/scripts/smoke-test.sh"
ssh "$@" "$HOST" "cd '${OPT_DIR}' && python3 -B scripts/pet_runtime.py verify && if [ -x scripts/smoke-test-private.sh ]; then bash scripts/smoke-test-private.sh; fi"
