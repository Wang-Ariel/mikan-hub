#!/usr/bin/env bash
# Run as a separate process: errors in any probe (including setup) must reach rollback.
# Every failure names the failing probe and keeps its non-zero exit code for the caller.
set -euo pipefail
HOST="$1"
OPT_DIR="$2"
shift 2
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

fail() {
  echo "ERROR: Gate 6 $1 failed (exit $2); the rollout must be rolled back" >&2
  exit "$2"
}

PY=''
for cand in python3 python; do
  if "$cand" -B -c 'import sys; assert sys.version_info.major == 3' >/dev/null 2>&1; then
    PY="$cand"; break
  fi
done
[ -n "$PY" ] || fail "setup (no local Python 3 interpreter)" 1
RC=0
SMOKE="$(ssh "$@" "$HOST" "python3 -B '${OPT_DIR}/scripts/deploy_helpers.py' smoke-env '${OPT_DIR}/.env'")" || RC=$?
[ "$RC" -eq 0 ] || fail "setup (reading smoke settings from the host)" "$RC"
field() {
  printf '%s' "$SMOKE" | "$PY" -B -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]])' "$1" \
    || fail "setup (parsing $1 from the host smoke settings)" "$?"
}
ENABLE_IMMICH="$(field ENABLE_IMMICH)"
ENABLE_ARTIFACT_HOST="$(field ENABLE_ARTIFACT_HOST)"
RELAY_URL="${RELAY_URL:-$(field APP_URL)}"
PHOTOS_URL="${PHOTOS_URL:-$(field PHOTOS_PUBLIC_URL)}"
export RELAY_URL PHOTOS_URL ENABLE_IMMICH ENABLE_ARTIFACT_HOST
bash "$ROOT/scripts/smoke-test.sh" || fail "public smoke test (scripts/smoke-test.sh)" "$?"

# Host-side probes. The remote shell reports which probe failed; a present private
# probe that is not executable is skipped loudly, never silently.
RC=0
ssh "$@" "$HOST" "cd '${OPT_DIR}' || exit 1
python3 -B scripts/pet_runtime.py verify || { rc=\$?; echo \"ERROR: Gate 6 host probe scripts/pet_runtime.py verify failed (exit \$rc)\" >&2; exit \$rc; }
if [ -x scripts/smoke-test-private.sh ]; then
  bash scripts/smoke-test-private.sh || { rc=\$?; echo \"ERROR: Gate 6 private host probe scripts/smoke-test-private.sh failed (exit \$rc)\" >&2; exit \$rc; }
elif [ -e scripts/smoke-test-private.sh ]; then
  echo 'WARNING: Gate 6 skipped scripts/smoke-test-private.sh: present but not executable' >&2
fi" || RC=$?
[ "$RC" -eq 0 ] || fail "host probes (pet_runtime.py verify / smoke-test-private.sh)" "$RC"
