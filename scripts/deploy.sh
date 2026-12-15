#!/usr/bin/env bash
# Manual deployment script for Orange Hub.
# Shares the exact host-side exclusive lock (.deploy.lock), Compose-compatible .env parsing,
# managed Caddy fragment parity check, candidate pre-validation, complete imported Caddy hash
# & structured /config/ JSON route verification, full config + image rollback through Gate 6,
# and rollout-token-fenced pending -> verified state separation with scripts/ci-deploy-to-vm.py.
#
# Usage:
#   DEPLOY_HOST="user@host" [DEPLOY_DIR=/opt/orange-hub] bash scripts/deploy.sh [--recreate-caddy]
#   bash scripts/deploy.sh user@host [--recreate-caddy]
set -euo pipefail

HOST="${DEPLOY_HOST:-}"
DEPLOY_DIR="${DEPLOY_DIR:-/opt/orange-hub}"
RECREATE_CADDY="0"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --recreate-caddy) RECREATE_CADDY="1"; shift ;;
    --deploy-dir) DEPLOY_DIR="${2:-}"; shift 2 ;;
    -*) echo "ERROR: Unknown option: $1" >&2; exit 2 ;;
    *)
      if [ -z "$HOST" ]; then
        HOST="$1"; shift
      else
        echo "ERROR: Unexpected argument: $1" >&2; exit 2
      fi
      ;;
  esac
done

if [ -z "$HOST" ]; then
  echo "ERROR: Target host is required. Pass as arg 1 or set DEPLOY_HOST." >&2
  echo "Usage: DEPLOY_HOST=user@host bash scripts/deploy.sh [--recreate-caddy]" >&2
  exit 2
fi

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GIT_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo "unknown")"
ROLLOUT_ID="manual-$(date -u +%Y%m%dT%H%M%SZ)-$$-$(printf '%04x%04x' "$RANDOM" "$RANDOM")"

echo "=== 1. Running pre-flight CI checks ==="
bash "${REPO_ROOT}/scripts/ci-local.sh"

git -C "$REPO_ROOT" diff --quiet HEAD -- || { echo 'Clean checkout required' >&2; exit 1; }
MAIN_SHA="$(git -C "$REPO_ROOT" ls-remote --exit-code origin refs/heads/main | cut -f1)"
[ "$MAIN_SHA" = "$GIT_SHA" ] || { echo 'Deploy only current origin/main' >&2; exit 1; }
PREV_SHA="$(ssh -o BatchMode=yes "$HOST" "cd '$DEPLOY_DIR' && python3 -B -c 'import json, pathlib; p=pathlib.Path(\".last-deployed-commit.json\"); print(json.loads(p.read_text())[\"gitSha\"] if p.exists() else \"none\")'")"
if [ "$PREV_SHA" != none ]; then
  [[ "$PREV_SHA" =~ ^[a-f0-9]{40}$ ]] || exit 1
  git -C "$REPO_ROOT" merge-base --is-ancestor "$PREV_SHA" "$GIT_SHA"
fi
LOCAL_PY=python3
if ! python3 -B -c 'import sys; assert sys.version_info.major == 3' >/dev/null 2>&1; then LOCAL_PY=python; fi

echo "=== 2. Staging candidate configs, helpers, patches & family-hub on ${HOST}:${DEPLOY_DIR} (rollout=${ROLLOUT_ID}) ==="
CAND_DIR="${DEPLOY_DIR}/.deploy-candidate-${ROLLOUT_ID}"

ssh -o BatchMode=yes "${HOST}" "mkdir -p '${CAND_DIR}/scripts' '${CAND_DIR}/caddy/templates' '${CAND_DIR}/immich' '${CAND_DIR}/family-hub' '${CAND_DIR}/patches/pingvin' '${DEPLOY_DIR}/caddy-conf.d' '${DEPLOY_DIR}/caddy-site-addons'"
tar -C "${REPO_ROOT}" -cf - Caddyfile docker-compose.yml immich/docker-compose.yml caddy/templates scripts/deploy_helpers.py | ssh -o BatchMode=yes "${HOST}" "tar -C '${CAND_DIR}' -xf -"
"$LOCAL_PY" -B "$REPO_ROOT/scripts/pet_runtime.py" archive | ssh -o BatchMode=yes "$HOST" "tar -C '$CAND_DIR' -xf -"
tar -C "${REPO_ROOT}/patches/pingvin" --exclude="__pycache__" --exclude="*.pyc" -cf - . | ssh -o BatchMode=yes "${HOST}" "tar -C '${CAND_DIR}/patches/pingvin' -xf -"

echo "=== 3. Locked candidate validation, rollout & structured Caddy verification ==="
[ "$(git -C "$REPO_ROOT" ls-remote --exit-code origin refs/heads/main | cut -f1)" = "$GIT_SHA" ]
ssh -o BatchMode=yes "${HOST}" \
  "PREV_SHA='$PREV_SHA' DEPLOY_DIR='${DEPLOY_DIR}' CAND_DIR='${CAND_DIR}' RECREATE_CADDY='${RECREATE_CADDY}' GIT_SHA='${GIT_SHA}' ROLLOUT_ID='${ROLLOUT_ID}' bash -s" << 'REMOTE_EOF'
set -euo pipefail

cleanup_candidate() {
  rm -rf "${CAND_DIR}" 2>/dev/null || true
}
trap cleanup_candidate EXIT

LOCK_FILE="${DEPLOY_DIR}/.deploy.lock"
OWNER_FILE="${DEPLOY_DIR}/.deploy.lock.owner.json"
STATE_FILE="${DEPLOY_DIR}/.last-deployed-commit.json"
VERIFIED_FILE="${DEPLOY_DIR}/.last-verified-commit.json"
BACKUP_DIR="${DEPLOY_DIR}/.deploy-rollback-${ROLLOUT_ID}"
HELPERS="${CAND_DIR}/scripts/deploy_helpers.py"

exec 9>>"${LOCK_FILE}"
flock -x 9

cd "$DEPLOY_DIR"
python3 -B - "$STATE_FILE" "$PREV_SHA" <<'PYBASE'
import json, pathlib, sys
p = pathlib.Path(sys.argv[1])
state = json.loads(p.read_text()) if p.exists() else {}
if state.get('deployState') == 'pending' or state.get('gitSha', 'none') != sys.argv[2]:
    raise SystemExit('Deployment baseline changed or not yet verified')
PYBASE
PET="$CAND_DIR/scripts/pet_runtime.py"
LOCK_TOKEN="${ROLLOUT_ID}"
printf '{"pid":%d,"token":"%s","source":"deploy.sh"}\n' "$$" "${LOCK_TOKEN}" > "${OWNER_FILE}.tmp"
mv -f "${OWNER_FILE}.tmp" "${OWNER_FILE}"

# Parse .env using Compose-compatible Python parser (NEVER Bash `source`!)
ENABLE_IMMICH="$(python3 -B "${HELPERS}" parse-env "${DEPLOY_DIR}/.env" --key ENABLE_IMMICH)"
ENABLE_IMMICH="${ENABLE_IMMICH:-false}"

# Enforce exact flag-to-managed-fragment parity (leaves unrelated private fragments untouched)
python3 -B "${HELPERS}" check-fragments "${DEPLOY_DIR}"

# Check running Caddy mounts & 4-variable env against candidate BEFORE modifying live files
ALLOW_RECREATE_ARG=()
if [ "${RECREATE_CADDY}" = "1" ]; then
  ALLOW_RECREATE_ARG+=(--allow-recreate)
fi
RECREATE_JSON="$(python3 -B "${HELPERS}" check-caddy-recreate "${DEPLOY_DIR}" "${ALLOW_RECREATE_ARG[@]}")"
NEED_RECREATE="$(printf '%s' "${RECREATE_JSON}" | python3 -B -c 'import json,sys; print("1" if json.loads(sys.stdin.read()).get("needRecreate") else "0")')"

# Pre-validate candidate Caddyfile in isolated container BEFORE touching live files (-T < /dev/null avoids stdin swallowing)
sudo docker compose --project-directory "${DEPLOY_DIR}" -f "${CAND_DIR}/docker-compose.yml" \
  run -T --rm --no-deps \
  -v "${CAND_DIR}/Caddyfile:/etc/caddy/Caddyfile:ro" \
  -v "${DEPLOY_DIR}/caddy-conf.d:/etc/caddy/conf.d:ro" \
  -v "${DEPLOY_DIR}/caddy-site-addons:/etc/caddy/site-addons:ro" \
  --entrypoint caddy caddy validate --config /etc/caddy/Caddyfile < /dev/null

# Snapshot COMPLETE known-good configs AND running container image IDs (retained through Gate 6)
mkdir -m 700 "${BACKUP_DIR}"
python3 -B "$PET" prepare "$CAND_DIR" "$BACKUP_DIR" "$ENABLE_IMMICH"
for f in Caddyfile docker-compose.yml; do
  if [ -f "${DEPLOY_DIR}/${f}" ]; then
    cp -a "${DEPLOY_DIR}/${f}" "${BACKUP_DIR}/${f}"
  fi
done
for sub in immich caddy family-hub patches scripts; do
  if [ -d "${DEPLOY_DIR}/${sub}" ]; then
    cp -a "${DEPLOY_DIR}/${sub}" "${BACKUP_DIR}/${sub}"
  fi
done
python3 -B - "${BACKUP_DIR}/prev-images.json" <<'PYIMG'
import json, subprocess, sys
def insp(name, fmt):
    p = subprocess.run(["sudo", "docker", "inspect", name, "--format", fmt], stdin=subprocess.DEVNULL, capture_output=True, text=True)
    return p.stdout.strip() if p.returncode == 0 else ""
meta = {
    "hubImageId": insp("home-family-hub", "{{.Image}}"),
    "hubImageTag": insp("home-family-hub", "{{.Config.Image}}"),
    "pingvinImageId": insp("home-pingvin-share", "{{.Image}}"),
    "pingvinImageTag": insp("home-pingvin-share", "{{.Config.Image}}"),
}
if not all(meta.values()):
    raise SystemExit('Cannot capture all rollback images')
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(meta, f, indent=2)
PYIMG

restore_snapshot() {
  echo "ERROR: Rollout ${ROLLOUT_ID} failed — restoring full previous config and container images..." >&2
  for f in Caddyfile docker-compose.yml; do
    if [ -f "${BACKUP_DIR}/${f}" ]; then
      cp -a "${BACKUP_DIR}/${f}" "${DEPLOY_DIR}/${f}"
    fi
  done
  for sub in immich caddy family-hub patches scripts; do
    if [ -d "${BACKUP_DIR}/${sub}" ]; then
      rm -rf "${DEPLOY_DIR:?}/${sub}"
      cp -a "${BACKUP_DIR}/${sub}" "${DEPLOY_DIR}/${sub}"
    fi
  done
  python3 -B - "${BACKUP_DIR}/prev-images.json" <<'PYRESTORE'
import json, subprocess, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    meta = json.load(f)
for id_k, tag_k in (("hubImageId", "hubImageTag"), ("pingvinImageId", "pingvinImageTag")):
    img_id = (meta.get(id_k) or "").strip()
    img_tag = (meta.get(tag_k) or "").strip()
    if img_id and img_tag:
        subprocess.run(["sudo", "docker", "tag", img_id, img_tag], stdin=subprocess.DEVNULL, check=False)
PYRESTORE
  python3 -B "$PET" restore "$BACKUP_DIR"
  python3 -B "$PET" compose up -d --no-build pingvin-share family-hub < /dev/null
  python3 -B "$PET" verify-restore "$BACKUP_DIR"
  if [ "${NEED_RECREATE}" = "1" ]; then
    (cd "${DEPLOY_DIR}" && sudo docker compose up -d --force-recreate --no-deps caddy < /dev/null)
  else
    sudo docker exec home-caddy caddy reload --config /etc/caddy/Caddyfile < /dev/null
  fi
  rm -rf "${BACKUP_DIR}" 2>/dev/null || true
}

# Keep the swap inside the strict subshell. Testing the subshell with || disables errexit.
set +e
(
set -euo pipefail
python3 -B "$PET" switch "$CAND_DIR" "$BACKUP_DIR"
# Swap validated candidate into live deployment directory
cp -f "${CAND_DIR}/Caddyfile" "${DEPLOY_DIR}/Caddyfile"
cp -f "${CAND_DIR}/docker-compose.yml" "${DEPLOY_DIR}/docker-compose.yml"
mkdir -p "${DEPLOY_DIR}/immich" "${DEPLOY_DIR}/caddy/templates" "${DEPLOY_DIR}/family-hub" "${DEPLOY_DIR}/patches/pingvin" "${DEPLOY_DIR}/scripts"
cp -f "${CAND_DIR}/immich/docker-compose.yml" "${DEPLOY_DIR}/immich/docker-compose.yml"
cp -f "${CAND_DIR}/scripts/deploy_helpers.py" "$PET" "${DEPLOY_DIR}/scripts/"
cp -rf "${CAND_DIR}/caddy/templates/." "${DEPLOY_DIR}/caddy/templates/"
cp -rf "${CAND_DIR}/family-hub/." "${DEPLOY_DIR}/family-hub/"
cp -rf "${CAND_DIR}/patches/pingvin/." "${DEPLOY_DIR}/patches/pingvin/"

cd "${DEPLOY_DIR}"

  python3 -B "$PET" compose build pingvin-share family-hub < /dev/null
  python3 -B "$PET" probe
  if [ "${ENABLE_IMMICH}" = "true" ]; then
    DRY="$(python3 -B "$PET" compose run -T --rm --no-deps family-hub node server.js --check-immich-bindings --dry-run < /dev/null 2>/dev/null)"
    if [ -d .pet-runtime ]; then grep -Fq '(0 pending migration)' <<< "$DRY"; fi
  fi
  python3 -B "$PET" compose up -d --no-build pingvin-share family-hub < /dev/null
  python3 -B "$PET" verify

  if [ "${NEED_RECREATE}" = "1" ]; then
    sudo docker compose up -d --force-recreate --no-deps caddy < /dev/null
  else
    sudo docker exec home-caddy caddy reload --config /etc/caddy/Caddyfile < /dev/null
  fi

  # Verify SHA-256 of main Caddyfile AND every imported *.caddy fragment inside home-caddy
  python3 -B "${DEPLOY_DIR}/scripts/deploy_helpers.py" verify-hashes "${DEPLOY_DIR}" > /dev/null

  CADDY_LIVE_CFG=""
  for _ in $(seq 1 30); do
    if CADDY_LIVE_CFG="$(sudo docker exec home-caddy wget -qO- http://127.0.0.1:2019/config/ < /dev/null 2>/dev/null)" && [ -n "${CADDY_LIVE_CFG}" ]; then
      break
    fi
    sleep 0.5
  done
  if [ -z "${CADDY_LIVE_CFG}" ]; then
    echo "ERROR: Failed to fetch live Caddy /config/ JSON" >&2
    exit 1
  fi

  printf '%s' "${CADDY_LIVE_CFG}" | python3 -B "${DEPLOY_DIR}/scripts/deploy_helpers.py" verify-routes "${DEPLOY_DIR}" -
)
ROLLOUT_RC=$?
set -e

if [ "${ROLLOUT_RC}" -ne 0 ]; then
  restore_snapshot
  exit "${ROLLOUT_RC}"
fi

# Record pending state bound to immutable ROLLOUT_ID while preserving lastVerified separately
python3 -B - "${STATE_FILE}" "${VERIFIED_FILE}" "${GIT_SHA}" "${ROLLOUT_ID}" "${BACKUP_DIR}" "${NEED_RECREATE}" <<'PYSTATE'
import datetime, json, os, sys
state_p, verified_p, sha, rid, backup_dir, need_rec = sys.argv[1:7]
last_verified = None
if os.path.isfile(verified_p):
    try:
        with open(verified_p, "r", encoding="utf-8") as f:
            last_verified = json.load(f)
    except Exception:
        last_verified = None
elif os.path.isfile(state_p):
    try:
        with open(state_p, "r", encoding="utf-8") as f:
            prev = json.load(f)
        if prev.get("deployState") == "verified" or prev.get("gitSha"):
            last_verified = prev.get("lastVerified") or prev
    except Exception:
        last_verified = None

payload = {
    "gitSha": sha,
    "rolloutId": rid,
    "deployState": "pending",
    "backupDir": backup_dir,
    "recreatedCaddy": need_rec == "1",
    "lastVerified": last_verified,
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
}
tmp = f"{state_p}.tmp.{os.getpid()}"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(payload, f, indent=2, sort_keys=True)
    f.write("\n")
os.replace(tmp, state_p)
PYSTATE

sudo docker ps --format "table {{.Names}}\t{{.Status}}" < /dev/null
REMOTE_EOF

echo "=== 4. Running Gate 6 post-deploy live smoke test (rollout=${ROLLOUT_ID}) ==="
sleep 3
GATE6_RC=0
bash "${REPO_ROOT}/scripts/gate6.sh" "$HOST" "$DEPLOY_DIR" -o BatchMode=yes || GATE6_RC=$?

if [ "${GATE6_RC}" -ne 0 ]; then
  echo "=== Gate 6 FAILED — executing locked rollback for rollout=${ROLLOUT_ID} ===" >&2
  ssh -o BatchMode=yes "${HOST}" \
    "DEPLOY_DIR='${DEPLOY_DIR}' ROLLOUT_ID='${ROLLOUT_ID}' bash -s" << 'REMOTE_RB'
set -euo pipefail
LOCK_FILE="${DEPLOY_DIR}/.deploy.lock"
STATE_FILE="${DEPLOY_DIR}/.last-deployed-commit.json"
BACKUP_DIR="${DEPLOY_DIR}/.deploy-rollback-${ROLLOUT_ID}"
exec 9>>"${LOCK_FILE}"
flock -x 9

CUR_RID="$(python3 -B -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("rolloutId","") if d.get("deployState")=="pending" else "")' "${STATE_FILE}" 2>/dev/null || true)"
if [ "${CUR_RID}" != "${ROLLOUT_ID}" ]; then
  echo "ERROR: Refusing Gate 6 rollback: active rollout (${CUR_RID}) != ${ROLLOUT_ID}" >&2
  exit 1
fi
if [ ! -d "${BACKUP_DIR}" ]; then
  echo "ERROR: Missing rollback snapshot ${BACKUP_DIR}" >&2
  exit 1
fi
for f in Caddyfile docker-compose.yml; do
  if [ -f "${BACKUP_DIR}/${f}" ]; then
    cp -a "${BACKUP_DIR}/${f}" "${DEPLOY_DIR}/${f}"
  fi
done
for sub in immich caddy family-hub patches scripts; do
  if [ -d "${BACKUP_DIR}/${sub}" ]; then
    rm -rf "${DEPLOY_DIR:?}/${sub}"
    cp -a "${BACKUP_DIR}/${sub}" "${DEPLOY_DIR}/${sub}"
  fi
done
python3 -B - "${BACKUP_DIR}/prev-images.json" <<'PYRESTORE'
import json, subprocess, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    meta = json.load(f)
for id_k, tag_k in (("hubImageId", "hubImageTag"), ("pingvinImageId", "pingvinImageTag")):
    img_id = (meta.get(id_k) or "").strip()
    img_tag = (meta.get(tag_k) or "").strip()
    if img_id and img_tag:
        subprocess.run(["sudo", "docker", "tag", img_id, img_tag], stdin=subprocess.DEVNULL, check=False)
PYRESTORE
cd "${DEPLOY_DIR}"
PET="$BACKUP_DIR/pet_runtime.py"
python3 -B "$PET" restore "$BACKUP_DIR"
python3 -B "$PET" compose up -d --no-build pingvin-share family-hub < /dev/null
python3 -B "$PET" verify-restore "$BACKUP_DIR"
sudo docker exec home-caddy caddy reload --config /etc/caddy/Caddyfile < /dev/null || sudo docker compose up -d --force-recreate --no-deps caddy < /dev/null
python3 -B - "${STATE_FILE}" <<'PYSTATE'
import json, os, sys
p = sys.argv[1]
cur = json.load(open(p, "r", encoding="utf-8"))
prev = cur.get("lastVerified")
if isinstance(prev, dict) and prev.get("gitSha"):
    tmp = f"{p}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(prev, f, indent=2, sort_keys=True)
        f.write("\n")
    os.replace(tmp, p)
PYSTATE
rm -rf "${BACKUP_DIR}" 2>/dev/null || true
echo "[ROLLBACK OK] Restored previous verified config and container images." >&2
REMOTE_RB
  exit "${GATE6_RC}"
fi

# Locked promotion: reacquire .deploy.lock and verify BOTH rolloutId AND gitSha before promoting!
ssh -o BatchMode=yes "${HOST}" \
  "DEPLOY_DIR='${DEPLOY_DIR}' GIT_SHA='${GIT_SHA}' ROLLOUT_ID='${ROLLOUT_ID}' bash -s" << 'REMOTE_PROMOTE'
set -euo pipefail
LOCK_FILE="${DEPLOY_DIR}/.deploy.lock"
STATE_FILE="${DEPLOY_DIR}/.last-deployed-commit.json"
VERIFIED_FILE="${DEPLOY_DIR}/.last-verified-commit.json"
BACKUP_DIR="${DEPLOY_DIR}/.deploy-rollback-${ROLLOUT_ID}"
exec 9>>"${LOCK_FILE}"
flock -x 9

python3 -B - "${STATE_FILE}" "${VERIFIED_FILE}" "${GIT_SHA}" "${ROLLOUT_ID}" <<'PYVER'
import datetime, json, os, sys
state_p, verified_p, sha, rid = sys.argv[1:5]
with open(state_p, "r", encoding="utf-8") as f:
    data = json.load(f)
if data.get("rolloutId") != rid or data.get("gitSha") != sha or data.get("deployState") != "pending":
    raise SystemExit(
        f"ERROR: Cannot promote deploy state: active=({data.get('rolloutId')}, {data.get('gitSha')}, {data.get('deployState')}) "
        f"expected=({rid}, {sha}, pending)"
    )
now = datetime.datetime.now(datetime.timezone.utc).isoformat()
verified = {
    "gitSha": sha,
    "rolloutId": rid,
    "deployState": "verified",
    "verifiedAt": now,
    "updatedAt": now,
}
for target in (verified_p, state_p):
    tmp = f"{target}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(verified, f, indent=2, sort_keys=True)
        f.write("\n")
    os.replace(tmp, target)
PYVER

rm -rf "${BACKUP_DIR}" 2>/dev/null || true
REMOTE_PROMOTE

echo "Deploy & verification complete (rollout=${ROLLOUT_ID}, state=verified)!"
