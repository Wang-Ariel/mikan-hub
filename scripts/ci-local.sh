#!/usr/bin/env bash
# Run local pre-flight CI (Gates 1-3, plus tiered Gate 4 Playwright E2E).
#
# Modes (mutually exclusive):
#   bash scripts/ci-local.sh              # Gates 1-3 + full Gate 4 iff UI/E2E files changed (or REQUIRE_GATE4=1)
#   bash scripts/ci-local.sh --ui-fast    # Fast UI guardrail lane: Gate 1 UI static semantic guard (<1s) + targeted 390px E2E
#   bash scripts/ci-local.sh --full       # Mandatory full Gates 1-4 (same as REQUIRE_GATE4=1)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE="default"
SAW_UI_FAST="0"
SAW_FULL="0"
FORCE_GATE4="${REQUIRE_GATE4:-0}"
PRINT_TIER_ONLY="0"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --ui-fast)
      SAW_UI_FAST="1"
      MODE="ui-fast"
      shift
      ;;
    --full)
      SAW_FULL="1"
      FORCE_GATE4="1"
      shift
      ;;
    --print-gate4-decision)
      PRINT_TIER_ONLY="1"
      shift
      ;;
    *)
      echo "ERROR: Unknown argument: $1" >&2
      echo "Usage: bash scripts/ci-local.sh [--ui-fast | --full]" >&2
      exit 2
      ;;
  esac
done

if [ "$SAW_UI_FAST" = "1" ] && [ "$SAW_FULL" = "1" ]; then
  echo "ERROR: --ui-fast and --full are mutually exclusive." >&2
  echo "Usage: bash scripts/ci-local.sh [--ui-fast | --full]" >&2
  exit 2
fi

now_ms() {
  node -e 'process.stdout.write(String(Date.now()))'
}

format_elapsed_sec() {
  node -e 'const ms = Math.max(0, Number(process.argv[2]) - Number(process.argv[1])); process.stdout.write((ms / 1000).toFixed(2));' "$1" "$2"
}

detect_ui_changes() {
  local raw=""
  if ! raw="$(node "${REPO_ROOT}/scripts/detect-ui-changes.mjs" --mode local --repo "${REPO_ROOT}")"; then
    echo "true:detector_error"
    return 0
  fi
  local changed="true"
  local reason="detector_unknown"
  local line
  while IFS= read -r line; do
    case "$line" in
      ui_changed=*) changed="${line#ui_changed=}" ;;
      ui_reason=*) reason="${line#ui_reason=}" ;;
    esac
  done <<< "$raw"
  echo "${changed}:${reason}"
}

if [ "$PRINT_TIER_ONLY" = "1" ]; then
  if [ "$MODE" = "ui-fast" ]; then
    echo "run:ui-fast"
  elif [ "$FORCE_GATE4" = "1" ]; then
    echo "run:forced"
  else
    DECISION="$(detect_ui_changes)"
    case "$DECISION" in
      true:*) echo "run:${DECISION#true:}" ;;
      *) echo "skip:${DECISION#false:}" ;;
    esac
  fi
  exit 0
fi

cd "${REPO_ROOT}/tests"

if [ "$MODE" = "ui-fast" ]; then
  START_MS="$(now_ms)"
  echo "=== Local CI (--ui-fast): Gate 1 UI Static Semantic Guard + Targeted 390px Geometric E2E ==="
  node ui-static-guard.mjs
  if [ ! -d "${REPO_ROOT}/tests/node_modules/playwright" ]; then
    echo "ERROR: Playwright is required for --ui-fast (not installed in tests/node_modules)." >&2
    echo "  [HINT] Install with: cd tests && npm install && npx playwright install chromium" >&2
    exit 1
  fi
  E2E_UI_FAST=1 node e2e-layout.mjs --ui-fast
  END_MS="$(now_ms)"
  ELAPSED_SEC="$(format_elapsed_sec "$START_MS" "$END_MS")"
  echo "=== Local CI (--ui-fast) PASSED in ${ELAPSED_SEC}s ==="
  exit 0
fi

node static-and-contract.mjs
PY_BIN=""
for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1 && "$cand" -B -c "import sys; assert sys.version_info[0] == 3" >/dev/null 2>&1; then
    PY_BIN="$cand"
    break
  fi
done
if [ -z "$PY_BIN" ]; then
  echo "ERROR: Python 3 is required for local CI unit tests" >&2
  exit 1
fi
PYTHONDONTWRITEBYTECODE=1 "$PY_BIN" -B test_deploy_helpers.py
PYTHONDONTWRITEBYTECODE=1 "$PY_BIN" -B test_android_publish_helper.py
node album-review.mjs
node album-rules.mjs
node shared-family.mjs
node drop-relay.mjs
node drop-push.mjs
node drop-shortcut.mjs
node desktop-auth.mjs
node pingvin-oauth-state.mjs
node duplicate-review.mjs
node vision-picker.mjs
node album-meta.mjs
node sw-thumb-cache.mjs
node delete-tombstones.mjs
node preview-images.mjs
node share-folder.mjs
node drop-folder.mjs
node artifact-token-settings.mjs
node api-integration.mjs

RUN_GATE4="0"
GATE4_REASON=""
if [ "$FORCE_GATE4" = "1" ]; then
  RUN_GATE4="1"
  GATE4_REASON="forced (--full / REQUIRE_GATE4=1)"
else
  UI_DECISION="$(detect_ui_changes)"
  case "$UI_DECISION" in
    true:*)
      RUN_GATE4="1"
      GATE4_REASON="UI/E2E change detected (${UI_DECISION#true:})"
      ;;
    *)
      RUN_GATE4="0"
      GATE4_REASON="no UI/E2E files changed"
      ;;
  esac
fi

if [ "$RUN_GATE4" = "0" ]; then
  echo "=== Gate 4 Playwright E2E SKIPPED (+0s: ${GATE4_REASON}; pass --full or REQUIRE_GATE4=1 to force) ==="
  echo "=== Local CI Summary: Gates 1-3 PASSED (Gate 4 skipped cleanly +0s) ==="
  exit 0
fi

echo "=== Gate 4 Playwright E2E ENABLED (${GATE4_REASON}) ==="
if [ -d "${REPO_ROOT}/tests/node_modules/playwright" ]; then
  E2E_UI_FAST=0 node e2e-layout.mjs --full
  node shared-family-ui.mjs
  node duplicate-review-ui.mjs
  node album-organize-ui.mjs
  node album-review-ui.mjs
  node album-rules-ui.mjs
  node preview-images-ui.mjs
  node drop-ui.mjs
  node desktop-auth-ui.mjs
  node oauth-login-ui.mjs
  node share-folder-ui.mjs
  node drop-folder-ui.mjs
  node artifact-token-settings-ui.mjs
  echo "=== Local CI Summary: Gates 1-4 ALL PASSED ==="
else
  echo "ERROR: Gate 4 Playwright E2E was selected (${GATE4_REASON}) but playwright is not installed in tests/node_modules." >&2
  echo "  [HINT] Install with: cd tests && npm install && npx playwright install chromium" >&2
  exit 1
fi
