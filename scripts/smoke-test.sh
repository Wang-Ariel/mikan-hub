#!/usr/bin/env bash
# Gate 6: Live post-deploy smoke test for Orange Hub (core + enabled optional modules)
#
# Required:
#   RELAY_URL            — Canonical HTTPS origin of Orange Hub (e.g. https://hub.example.com)
# Optional (condition-gated):
#   ENABLE_IMMICH        — "true" to require Immich cloud photos probes (default: auto if PHOTOS_URL set)
#   PHOTOS_URL           — Immich HTTPS origin (required when ENABLE_IMMICH=true)
#   ENABLE_ARTIFACT_HOST — "true" to require /a/ hosted-artifact proxy check, "false" to assert 404 closed
#   SMOKE_OAUTH_PROVIDERS — Comma-separated OAuth providers expected to redirect with prompt=select_account
#                           (default: auto-detected from /api/family/me oauthProviders)
#   PRIVATE_SMOKE_HOOK   — Optional path to host-local private smoke script (never tracked in public repo)
set -euo pipefail

RELAY="${RELAY_URL:?RELAY_URL is required (e.g. RELAY_URL=https://hub.example.com)}"
RELAY="${RELAY%/}"
ENABLE_IMMICH="${ENABLE_IMMICH:-}"
PHOTOS="${PHOTOS_URL:-}"
PHOTOS="${PHOTOS%/}"
ENABLE_ARTIFACT_HOST="${ENABLE_ARTIFACT_HOST:-}"
PRIVATE_SMOKE_HOOK="${PRIVATE_SMOKE_HOOK:-}"

if [ -z "$ENABLE_IMMICH" ]; then
  if [ -n "$PHOTOS" ]; then
    ENABLE_IMMICH="true"
  else
    ENABLE_IMMICH="false"
  fi
fi

echo "=== Gate 6: Post-Deploy Live Smoke Test ==="

# 1. Orange Hub health
HEALTH="$(curl -fsS --max-time 15 "${RELAY}/api/family/health")"
echo "$HEALTH" | grep -q '"ok":true' || { echo "FAIL: health check: $HEALTH" >&2; exit 1; }
echo "  [PASS] Hub /api/family/health OK"

# 2. Root HTML has dynamic ?v=<hash> cache-buster
HTML="$(curl -fsS --max-time 15 "${RELAY}/")"
echo "$HTML" | grep -Eq 'app\.js\?v=[a-f0-9]{10}' || { echo "FAIL: dynamic app.js hash missing" >&2; exit 1; }
echo "  [PASS] Hub / serves dynamic cache-busted app.js"

# 3. OAuth redirects include prompt=select_account for enabled providers
PROVIDERS="${SMOKE_OAUTH_PROVIDERS:-}"
if [ -z "$PROVIDERS" ]; then
  AVAIL_JSON="$(curl -fsS --max-time 15 "${RELAY}/api/oauth/available" 2>/dev/null || echo "[]")"
  if command -v node >/dev/null 2>&1; then
    PROVIDERS="$(printf '%s' "$AVAIL_JSON" | node -e 'const fs=require("fs"); const d=JSON.parse(fs.readFileSync(0,"utf8")||"[]"); const arr=Array.isArray(d)?d:(d.oauthProviders||[]); console.log(arr.filter(x=>typeof x==="string").join(","));' 2>/dev/null || true)"
  elif command -v python3 >/dev/null 2>&1 && python3 -B -c "import sys" >/dev/null 2>&1; then
    PROVIDERS="$(printf '%s' "$AVAIL_JSON" | python3 -B -c 'import json,sys; d=json.loads(sys.stdin.read() or "[]"); arr=d if isinstance(d,list) else (d.get("oauthProviders") or []); print(",".join(p for p in arr if isinstance(p,str)))' 2>/dev/null || true)"
  fi
fi

if [ -n "$PROVIDERS" ]; then
  IFS=',' read -r -a PROV_ARR <<< "$PROVIDERS"
  for prov in "${PROV_ARR[@]}"; do
    prov="$(printf '%s' "$prov" | tr -d '[:space:]')"
    [ -z "$prov" ] && continue
    LOC="$(curl -sI --max-time 15 "${RELAY}/api/oauth/auth/${prov}" | grep -i '^location:' | tr -d '\r' || true)"
    echo "$LOC" | grep -q 'prompt=select_account' || {
      echo "FAIL: OAuth provider '${prov}' redirect missing prompt=select_account (${LOC})" >&2
      exit 1
    }
    echo "  [PASS] OAuth (${prov}) redirect includes prompt=select_account"
  done
else
  echo "  [INFO] No OAuth providers configured in /api/family/me; skipping OAuth redirect probe"
fi

# 4. Optional Immich Cloud Photos probe (fail-closed when ENABLE_IMMICH=true)
if [ "$ENABLE_IMMICH" = "true" ]; then
  if [ -z "$PHOTOS" ]; then
    echo "FAIL: ENABLE_IMMICH=true but PHOTOS_URL is empty" >&2
    exit 1
  fi
  PING="$(curl -fsS --max-time 15 "${PHOTOS}/api/server/ping")"
  echo "$PING" | grep -q '"pong"' || { echo "FAIL: Immich ping failed: $PING" >&2; exit 1; }
  IMMICH_CFG="$(curl -fsS --max-time 15 "${PHOTOS}/api/server/config")"
  echo "$IMMICH_CFG" | grep -q '"isInitialized":true' || { echo "FAIL: Immich not initialized" >&2; exit 1; }
  echo "  [PASS] Immich cloud photos live & initialized"
else
  echo "  [INFO] ENABLE_IMMICH=false; skipping Immich probe"
fi

# 5. Optional Artifact Host check (strict positive evidence when enabled; explicit closure of both paths when disabled)
if [ "$ENABLE_ARTIFACT_HOST" = "false" ]; then
  for art_path in "/a/__probe_disabled__/" "/api/artifact-host/health"; do
    ART_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "${RELAY}${art_path}")"
    if [ "$ART_CODE" != "404" ] && [ "$ART_CODE" != "503" ]; then
      echo "FAIL: ENABLE_ARTIFACT_HOST=false expected 404/503 on ${art_path}, got HTTP ${ART_CODE}" >&2
      exit 1
    fi
  done
  echo "  [PASS] Disabled /a/* and /api/artifact-host/* routes are explicitly closed"
elif [ "$ENABLE_ARTIFACT_HOST" = "true" ]; then
  ART_BODY_FILE="$(mktemp)"
  trap 'rm -f "$ART_BODY_FILE"' EXIT
  ART_CODE="$(curl -s -o "$ART_BODY_FILE" -w '%{http_code}' --max-time 15 "${RELAY}/api/artifact-host/health")"
  if [ "$ART_CODE" != "200" ] && [ "$ART_CODE" != "204" ] && [ "$ART_CODE" != "401" ] && [ "$ART_CODE" != "403" ]; then
    echo "FAIL: ENABLE_ARTIFACT_HOST=true expected active upstream response on /api/artifact-host/health, got HTTP ${ART_CODE}" >&2
    exit 1
  fi
  if grep -q "Hosted artifacts module is disabled" "$ART_BODY_FILE" 2>/dev/null; then
    echo "FAIL: ENABLE_ARTIFACT_HOST=true but /api/artifact-host/health hit disabled static 404 handler" >&2
    exit 1
  fi
  ART_PAGE_CODE="$(curl -s -o "$ART_BODY_FILE" -w '%{http_code}' --max-time 15 "${RELAY}/a/__probe_enabled__/")"
  if [ "$ART_PAGE_CODE" = "502" ] || [ "$ART_PAGE_CODE" = "503" ] || [ "$ART_PAGE_CODE" = "000" ] || grep -q "Hosted artifacts module is disabled" "$ART_BODY_FILE" 2>/dev/null; then
    echo "FAIL: ENABLE_ARTIFACT_HOST=true but /a/* did not reach active artifact-host upstream (HTTP ${ART_PAGE_CODE})" >&2
    exit 1
  fi
  echo "  [PASS] Artifact host routes active & verified (health HTTP ${ART_CODE}, pages HTTP ${ART_PAGE_CODE})"
else
  echo "  [INFO] ENABLE_ARTIFACT_HOST not specified; skipping artifact-host probe"
fi

# 6. Optional host-local private smoke hook (never committed to public repo)
if [ -n "$PRIVATE_SMOKE_HOOK" ]; then
  if [ ! -x "$PRIVATE_SMOKE_HOOK" ]; then
    echo "FAIL: PRIVATE_SMOKE_HOOK is set but not executable: ${PRIVATE_SMOKE_HOOK}" >&2
    exit 1
  fi
  bash "$PRIVATE_SMOKE_HOOK"
  echo "  [PASS] Host-local private smoke hook passed"
fi

echo "ALL Gate 6 live smoke tests passed!"
