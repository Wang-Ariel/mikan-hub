#!/usr/bin/env bash
# Build signed Mikan Hub Android Release APK on a remote build host and atomically
# publish it to the admin-owned Pingvin Share with:
#   - Safe data-only SSH parameter passing (base64 JSON, zero remote shell interpolation)
#   - Canonical path validation & fresh per-release staging directory (never destructive rm -rf on unverified paths)
#   - Host-side exclusive lock serializing manual and CI releases
#   - Pre-sign & post-sign signing certificate SHA-256 fingerprint verification (ANDROID_EXPECTED_CERT_SHA256)
#   - Consistent SQLite online backup API (WAL-safe)
#   - Full retention of previous Share/File rows and APK bytes until live metadata + download verification succeeds
#   - Transactional rollback on post-commit verification failure
#   - Atomic recording of published Android source fingerprint for CI eligibility
#
# Usage:
#   SSH_TARGET="user@host" bash scripts/release-android.sh [--dry-run] [--compile-only]
#   bash scripts/release-android.sh user@host [--dry-run] [--compile-only]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ANDROID_DIR="${REPO_ROOT}/android"
GRADLE_FILE="${ANDROID_DIR}/app/build.gradle.kts"
PUBLISH_HELPER="${REPO_ROOT}/scripts/android-publish-helper.py"
if command -v python3 >/dev/null 2>&1 && python3 -c 'pass' >/dev/null 2>&1; then
  PY_BIN="python3"
elif command -v python >/dev/null 2>&1 && python -c 'pass' >/dev/null 2>&1; then
  PY_BIN="python"
else
  echo "ERROR: No working python3/python interpreter found" >&2
  exit 1
fi

SSH_TARGET="${SSH_TARGET:-}"
DRY_RUN=0
COMPILE_ONLY=0

for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN=1
      ;;
    --compile-only)
      COMPILE_ONLY=1
      ;;
    -h|--help)
      echo "Usage: $0 [ssh_target] [--dry-run] [--compile-only]"
      exit 0
      ;;
    *)
      if [ -z "$SSH_TARGET" ]; then
        SSH_TARGET="$arg"
      else
        echo "ERROR: Unexpected argument: $arg" >&2
        exit 1
      fi
      ;;
  esac
done

if [ -z "$SSH_TARGET" ]; then
  echo "ERROR: SSH_TARGET is required (pass as arg 1 or set SSH_TARGET=user@host)." >&2
  exit 2
fi
SSH_OPTS_STR="${SSH_OPTS:--o BatchMode=yes -o ConnectTimeout=20}"
read -r -a SSH_OPTS_ARR <<< "$SSH_OPTS_STR"

DEPLOY_DIR="${DEPLOY_DIR:-/opt/orange-hub}"
REMOTE_BUILD_DIR="${REMOTE_BUILD_DIR:-${DEPLOY_DIR}/android-build}"
ANDROID_BUILDER_IMAGE="${ANDROID_BUILDER_IMAGE:-orangehub-android-builder:latest}"
PINGVIN_DB_PATH="${PINGVIN_DB_PATH:-${DEPLOY_DIR}/data/pingvin/data/pingvin-share.db}"
PINGVIN_UPLOADS_DIR="${PINGVIN_UPLOADS_DIR:-${DEPLOY_DIR}/data/pingvin/data/uploads/shares}"
ANDROID_APP_SHARE_ID="${ANDROID_APP_SHARE_ID:-orange-hub-android}"
RELAY_URL="${RELAY_URL:-}"
RELAY_URL="${RELAY_URL%/}"

if [ -n "$RELAY_URL" ]; then
  if ! [[ "$RELAY_URL" =~ ^https://[a-z0-9.-]+$ ]]; then
    echo "ERROR: RELAY_URL must be a canonical HTTPS origin without path/port/userinfo (got '${RELAY_URL}')" >&2
    exit 1
  fi
fi

if [ ! -f "$GRADLE_FILE" ]; then
  echo "ERROR: Missing $GRADLE_FILE" >&2
  exit 1
fi
if [ ! -f "$PUBLISH_HELPER" ]; then
  echo "ERROR: Missing $PUBLISH_HELPER" >&2
  exit 1
fi

# Validate share ID strictly as a single path component
if ! [[ "$ANDROID_APP_SHARE_ID" =~ ^[A-Za-z0-9_-]{1,64}$ ]]; then
  echo "ERROR: Invalid ANDROID_APP_SHARE_ID (must be a single safe path component): '${ANDROID_APP_SHARE_ID}'" >&2
  exit 1
fi

LOCAL_VER_OFFSET="${ANDROID_VERSION_CODE_OFFSET:-}"
LOCAL_VER_OVERRIDE="${ANDROID_VERSION_CODE_OVERRIDE:-}"

PARSED_VER="$("$PY_BIN" -B -c '
import importlib.util, sys
helper_path, gradle_path, off_raw, ovr_raw = sys.argv[1:5]
spec = importlib.util.spec_from_file_location("android_publish_helper", helper_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
with open(gradle_path, "r", encoding="utf-8") as f:
    ver_name, base_code = mod.parse_gradle_version_defaults(f.read())
eff_code, norm_off, norm_ovr = mod.resolve_effective_version_code(
    base_code,
    offset_raw=off_raw,
    override_raw=ovr_raw,
)
ovr_str = "" if norm_ovr is None else str(norm_ovr)
print(f"{ver_name}|{base_code}|{eff_code}|{norm_off}|{ovr_str}")
' "$PUBLISH_HELPER" "$GRADLE_FILE" "$LOCAL_VER_OFFSET" "$LOCAL_VER_OVERRIDE")"

IFS='|' read -r VERSION_NAME BASE_VERSION_CODE LOCAL_EFF_VERSION_CODE _LOCAL_NORM_OFFSET _LOCAL_NORM_OVERRIDE <<< "$PARSED_VER"

if ! [[ "$VERSION_NAME" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "ERROR: Invalid versionName in build.gradle.kts: '${VERSION_NAME}'" >&2
  exit 1
fi
if ! [[ "$BASE_VERSION_CODE" =~ ^[1-9][0-9]*$ ]]; then
  echo "ERROR: Invalid baseVersionCode in build.gradle.kts: '${BASE_VERSION_CODE}'" >&2
  exit 1
fi

# Compute Android source fingerprint from git checkout (and working-tree dirty hash if local edits exist)
ANDROID_TREE="${ANDROID_SOURCE_TREE:-$(git -C "$REPO_ROOT" rev-parse --verify HEAD:android 2>/dev/null || echo "")}"
GIT_SHA="${ANDROID_SOURCE_GIT_SHA:-$(git -C "$REPO_ROOT" rev-parse --verify HEAD 2>/dev/null || echo "")}"
REL_SH_BLOB="$(git -C "$REPO_ROOT" rev-parse --verify HEAD:scripts/release-android.sh 2>/dev/null || echo "absent")"
PUB_PY_BLOB="$(git -C "$REPO_ROOT" rev-parse --verify HEAD:scripts/android-publish-helper.py 2>/dev/null || echo "absent")"
RELEASE_SCRIPTS_HASH="${ANDROID_RELEASE_SCRIPTS_HASH:-$(printf '%s:%s' "$REL_SH_BLOB" "$PUB_PY_BLOB" | "$PY_BIN" -B -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.read().encode()).hexdigest())')}"
if [ -n "${ANDROID_SOURCE_FINGERPRINT:-}" ]; then
  ANDROID_FINGERPRINT="$ANDROID_SOURCE_FINGERPRINT"
else
  DIRTY_HASH="$("$PY_BIN" -B -c '
import hashlib, os, subprocess, sys
repo = sys.argv[1]
st = subprocess.check_output(
    ["git", "-C", repo, "status", "--porcelain", "--", "android", "scripts/release-android.sh", "scripts/android-publish-helper.py"],
    text=True,
).strip()
if not st:
    print("")
    raise SystemExit(0)
h = hashlib.sha256()
h.update(st.encode("utf-8"))
for root_rel in ("android",):
    base = os.path.join(repo, root_rel)
    for dp, dns, fns in os.walk(base):
        dns[:] = sorted(d for d in dns if d not in (".gradle", "build"))
        for fn in sorted(fns):
            if fn.endswith((".apk", ".jks", ".keystore")) or fn == "local.properties":
                continue
            p = os.path.join(dp, fn)
            rel = os.path.relpath(p, repo).replace(os.sep, "/")
            h.update(rel.encode("utf-8") + b"\0")
            with open(p, "rb") as f:
                h.update(f.read())
for rel in ("scripts/release-android.sh", "scripts/android-publish-helper.py"):
    p = os.path.join(repo, rel)
    if os.path.isfile(p):
        h.update(rel.encode("utf-8") + b"\0")
        with open(p, "rb") as f:
            h.update(f.read())
print(h.hexdigest())
' "$REPO_ROOT")"
  if [ -n "$DIRTY_HASH" ]; then
    ANDROID_FINGERPRINT="${ANDROID_TREE}:${RELEASE_SCRIPTS_HASH}:dirty-${DIRTY_HASH}"
  else
    ANDROID_FINGERPRINT="${ANDROID_TREE}:${RELEASE_SCRIPTS_HASH}"
  fi
fi

# Encode all remote configuration strictly as base64 JSON data (safe through OpenSSH command assembly!)
# Pass fields via NUL-delimited stdin (not env vars or argv) so Windows Git Bash / MSYS2
# never rewrites remote Linux paths like /opt/home-hub/android-build when invoking native Python.
CONFIG_B64="$(
  printf '%s\0' \
    "$REMOTE_BUILD_DIR" \
    "$ANDROID_BUILDER_IMAGE" \
    "$PINGVIN_DB_PATH" \
    "$PINGVIN_UPLOADS_DIR" \
    "$ANDROID_APP_SHARE_ID" \
    "$RELAY_URL" \
    "$VERSION_NAME" \
    "$BASE_VERSION_CODE" \
    "$LOCAL_VER_OFFSET" \
    "$LOCAL_VER_OVERRIDE" \
    "$COMPILE_ONLY" \
    "$ANDROID_TREE" \
    "$RELEASE_SCRIPTS_HASH" \
    "$ANDROID_FINGERPRINT" \
    "$GIT_SHA" \
    "${RELEASE_VERIFIER_USER_ID:-}" \
    "${RELEASE_INJECT_VERIFY_FAILURE:-0}" \
    "${DEPLOY_LOCK_PATH:-}" \
    "${DEPLOY_LOCK_TOKEN:-}" \
  | "$PY_BIN" -B -c '
import base64, json, sys
raw_parts = sys.stdin.buffer.read().split(b"\0")
if len(raw_parts) < 19:
    raise SystemExit("Internal error: incomplete config payload")
fields = [p.decode("utf-8") for p in raw_parts[:19]]
cfg = {
    "buildDir": fields[0],
    "builderImage": fields[1],
    "pingvinDb": fields[2],
    "uploadsDir": fields[3],
    "shareId": fields[4],
    "relayUrl": fields[5],
    "versionName": fields[6],
    "baseVersionCode": int(fields[7]),
    "versionCodeOffset": fields[8].strip(),
    "versionCodeOverride": fields[9].strip(),
    "compileOnly": fields[10] == "1",
    "androidTree": fields[11],
    "releaseScriptsHash": fields[12],
    "androidFingerprint": fields[13],
    "gitSha": fields[14],
    "verifierUserId": fields[15],
    "injectVerifyFailure": fields[16] == "1",
    "deployLockPath": fields[17],
    "deployLockToken": fields[18],
}
for k in ("buildDir", "builderImage", "pingvinDb", "uploadsDir", "shareId"):
    v = cfg[k]
    if not v or "\n" in v or "\r" in v or "\x00" in v:
        raise SystemExit(f"Unsafe control character in config field {k}")
# relayUrl is optional locally: remote host derives https://<HUB_BASE_HOST> from keystore env when omitted.
if "\n" in cfg["relayUrl"] or "\r" in cfg["relayUrl"] or "\x00" in cfg["relayUrl"]:
    raise SystemExit("Unsafe control character in config field relayUrl")
print(base64.b64encode(json.dumps(cfg).encode("utf-8")).decode("ascii"))
'
)"

if ! [[ "$CONFIG_B64" =~ ^[A-Za-z0-9+/=]+$ ]]; then
  echo "ERROR: Internal error encoding remote config" >&2
  exit 1
fi

echo "=== Mikan Hub Android Release ==="
echo "  Target host : ${SSH_TARGET}"
if [ -n "$LOCAL_VER_OFFSET" ] || [ -n "$LOCAL_VER_OVERRIDE" ]; then
  echo "  Version     : v${VERSION_NAME} (baseVersionCode=${BASE_VERSION_CODE}, localEffectiveVersionCode=${LOCAL_EFF_VERSION_CODE})"
else
  echo "  Version     : v${VERSION_NAME} (baseVersionCode=${BASE_VERSION_CODE}; remote keystore env offset/override applied if configured)"
fi
echo "  Mode        : $([ "$DRY_RUN" = "1" ] && echo "dry-run" || ([ "$COMPILE_ONLY" = "1" ] && echo "compile-only" || echo "build-and-publish"))"

if [ "$DRY_RUN" = "1" ]; then
  echo "  [DRY-RUN] Validating remote build prerequisites without mutating remote state..."
  ssh "${SSH_OPTS_ARR[@]}" "$SSH_TARGET" "python3 -B - '$CONFIG_B64'" << 'DRY_PY'
import base64, json, os, re, subprocess, sys

cfg = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
build_dir = cfg["buildDir"]
if os.path.islink(build_dir):
    raise SystemExit(f"Refusing symlink buildDir: {build_dir}")
canon = os.path.realpath(build_dir)
if not os.path.isdir(canon) or canon in ("/", "/opt", "/tmp", "/var", "/home"):
    raise SystemExit(f"Invalid canonical buildDir: {canon}")
ks_env = os.path.join(canon, ".keystore-v2.env")
if not os.path.isfile(ks_env):
    ks_env = os.path.join(canon, ".keystore.env")
if not os.path.isfile(ks_env):
    raise SystemExit(f"MISSING keystore env file (.keystore-v2.env or .keystore.env) in {canon}")
env_vals = {}
with open(ks_env, "r", encoding="utf-8") as ef:
    for line in ef:
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        env_vals[k.strip()] = v.strip().strip('"').strip("'")
ks_name = env_vals.get("ANDROID_KEYSTORE_FILE", "release.jks")
if "/" in ks_name or "\\" in ks_name or ".." in ks_name or not ks_name:
    raise SystemExit(f"Invalid ANDROID_KEYSTORE_FILE: {ks_name!r}")
off_raw = (cfg.get("versionCodeOffset") or "").strip() or (env_vals.get("ANDROID_VERSION_CODE_OFFSET") or "").strip() or "0"
ovr_raw = (cfg.get("versionCodeOverride") or "").strip() or (env_vals.get("ANDROID_VERSION_CODE_OVERRIDE") or "").strip()
if not re.match(r"^[0-9]+$", off_raw) or int(off_raw) > 2147483647:
    raise SystemExit(f"Invalid ANDROID_VERSION_CODE_OFFSET: {off_raw!r}")
if ovr_raw:
    if not re.match(r"^[1-9][0-9]*$", ovr_raw) or int(ovr_raw) > 2147483647:
        raise SystemExit(f"Invalid ANDROID_VERSION_CODE_OVERRIDE: {ovr_raw!r}")
    eff_code = int(ovr_raw)
else:
    eff_code = int(cfg["baseVersionCode"]) + int(off_raw)
    if eff_code <= 0 or eff_code > 2147483647:
        raise SystemExit(f"Computed versionCode out of range: {eff_code}")
builder_img = env_vals.get("ANDROID_BUILDER_IMAGE") or cfg["builderImage"]
hub_base_host = (env_vals.get("HUB_BASE_HOST") or "").strip().lower()
if not hub_base_host:
    raise SystemExit("MISSING HUB_BASE_HOST in keystore env")
expected_relay_origin = f"https://{hub_base_host}"
effective_relay_url = (cfg.get("relayUrl") or "").strip().rstrip("/") or expected_relay_origin
if effective_relay_url != expected_relay_origin:
    raise SystemExit(f"RELAY_URL ({effective_relay_url}) does not match keystore HUB_BASE_HOST origin ({expected_relay_origin})")
for req in (ks_env, os.path.join(canon, ks_name), cfg["pingvinDb"]):
    if not os.path.isfile(req):
        raise SystemExit(f"MISSING required file: {req}")
subprocess.run(["sudo", "docker", "image", "inspect", builder_img], stdout=subprocess.DEVNULL, check=True)
print(
    f"  [DRY-RUN] Remote keystore, env, Pingvin DB, canonical buildDir, and builder image verified "
    f"(v{cfg['versionName']}, baseVersionCode={cfg['baseVersionCode']}, offset={off_raw}, "
    f"override={ovr_raw or 'none'}, effectiveVersionCode={eff_code}, relay={effective_relay_url})."
)
DRY_PY
  exit 0
fi

echo "=== 1. Creating isolated per-release staging directory on ${SSH_TARGET} ==="
STAGING_B64="$(
  ssh "${SSH_OPTS_ARR[@]}" "$SSH_TARGET" "python3 -B - '$CONFIG_B64'" << 'PREP_PY'
import base64, json, os, sys, tempfile

cfg = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
build_dir = cfg["buildDir"]
if os.path.islink(build_dir):
    raise SystemExit(f"Refusing symlink buildDir: {build_dir}")
canon = os.path.realpath(build_dir)
if not os.path.isdir(canon) or canon in ("/", "/opt", "/tmp", "/var", "/home"):
    raise SystemExit(f"Invalid canonical buildDir: {canon}")
staging_root = os.path.join(canon, "staging")
if os.path.islink(staging_root):
    raise SystemExit(f"Refusing symlink staging root: {staging_root}")
os.makedirs(staging_root, exist_ok=True)
os.makedirs(os.path.join(canon, "out"), exist_ok=True)
os.makedirs(os.path.join(canon, "gradle-cache"), exist_ok=True)
staging_dir = tempfile.mkdtemp(prefix="release-", dir=staging_root)
print(base64.b64encode(staging_dir.encode("utf-8")).decode("ascii"))
PREP_PY
)"

if ! [[ "$STAGING_B64" =~ ^[A-Za-z0-9+/=]+$ ]]; then
  echo "ERROR: Failed to create isolated remote staging directory" >&2
  exit 1
fi

cleanup_remote_staging() {
  ssh "${SSH_OPTS_ARR[@]}" "$SSH_TARGET" "python3 -B - '$CONFIG_B64' '$STAGING_B64'" << 'CLEAN_PY' >/dev/null 2>&1 || true
import base64, json, os, subprocess, sys

cfg = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
staging_dir = base64.b64decode(sys.argv[2]).decode("utf-8")
canon_root = os.path.realpath(os.path.join(os.path.realpath(cfg["buildDir"]), "staging"))
if not os.path.islink(staging_dir):
    real_stage = os.path.realpath(staging_dir)
    if os.path.dirname(real_stage) == canon_root and os.path.basename(real_stage).startswith("release-"):
        subprocess.run(["sudo", "rm", "-rf", "--", real_stage], check=False)
CLEAN_PY
}
trap cleanup_remote_staging EXIT

echo "=== 2. Streaming android/ source & publish helper into isolated staging dir ==="
tar -C "$ANDROID_DIR" \
  --exclude=".gradle" \
  --exclude="build" \
  --exclude="app/build" \
  --exclude="local.properties" \
  --exclude="*.apk" \
  --exclude="*.jks" \
  --exclude="*.keystore" \
  -cf - . \
  | ssh "${SSH_OPTS_ARR[@]}" "$SSH_TARGET" \
      "python3 -B -c 'import base64,os,subprocess,sys; d=base64.b64decode(sys.argv[1]).decode(); assert os.path.isdir(d) and not os.path.islink(d); subprocess.run([\"tar\",\"-C\",d,\"-xf\",\"-\"], check=True)' '$STAGING_B64'"

base64 < "$PUBLISH_HELPER" \
  | ssh "${SSH_OPTS_ARR[@]}" "$SSH_TARGET" \
      "python3 -B -c 'import base64,os,sys; d=base64.b64decode(sys.argv[1]).decode(); assert os.path.isdir(d) and not os.path.islink(d); open(os.path.join(d,\".publish-helper.py\"),\"wb\").write(base64.b64decode(sys.stdin.read()))' '$STAGING_B64'"

echo "=== 3. Building signed Release APK inside ${ANDROID_BUILDER_IMAGE} & publishing with transactional rollback ==="
ssh "${SSH_OPTS_ARR[@]}" "$SSH_TARGET" "python3 -B - '$CONFIG_B64' '$STAGING_B64'" << 'REMOTE_PY'
import base64
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

cfg = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
staging_dir = base64.b64decode(sys.argv[2]).decode("utf-8")

build_dir = cfg["buildDir"]
if os.path.islink(build_dir):
    raise SystemExit(f"ERROR: Refusing symlink buildDir: {build_dir}")
canon_build = os.path.realpath(build_dir)
if not os.path.isdir(canon_build) or canon_build in ("/", "/opt", "/tmp", "/var", "/home"):
    raise SystemExit(f"ERROR: Invalid canonical buildDir: {canon_build}")

canon_staging_root = os.path.realpath(os.path.join(canon_build, "staging"))
if os.path.islink(staging_dir):
    raise SystemExit("ERROR: Refusing symlink staging_dir")
real_staging = os.path.realpath(staging_dir)
if os.path.dirname(real_staging) != canon_staging_root:
    raise SystemExit(f"ERROR: staging_dir escaped staging root: {real_staging}")

keystore_env = os.path.join(canon_build, ".keystore-v2.env")
if not os.path.isfile(keystore_env):
    keystore_env = os.path.join(canon_build, ".keystore.env")
if not os.path.isfile(keystore_env):
    raise SystemExit(f"ERROR: Missing keystore env file (.keystore-v2.env or .keystore.env) in {canon_build}")

ks_cfg = {}
with open(keystore_env, "r", encoding="utf-8") as ef:
    for raw in ef:
        s = raw.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        ks_cfg[k.strip()] = v.strip().strip('"').strip("'")

ks_file_name = ks_cfg.get("ANDROID_KEYSTORE_FILE", "").strip() or "release.jks"
if "/" in ks_file_name or "\\" in ks_file_name or ".." in ks_file_name:
    raise SystemExit(f"ERROR: Invalid ANDROID_KEYSTORE_FILE (must be a single filename): {ks_file_name!r}")

expected_app_id = ks_cfg.get("ANDROID_APPLICATION_ID", "").strip() or "org.orangehub.app"
expected_cert_sha256_raw = ks_cfg.get("ANDROID_EXPECTED_CERT_SHA256", "").strip()
expected_cert_sha256 = re.sub(r"[^0-9a-fA-F]", "", expected_cert_sha256_raw).lower()
if not expected_cert_sha256_raw:
    raise SystemExit("ERROR: ANDROID_EXPECTED_CERT_SHA256 certificate pin is required in keystore env for signed releases")
if not re.match(r"^[0-9a-f]{64}$", expected_cert_sha256):
    raise SystemExit("ERROR: ANDROID_EXPECTED_CERT_SHA256 in keystore env must be a 64-hex SHA-256 fingerprint")

builder_image = ks_cfg.get("ANDROID_BUILDER_IMAGE", "").strip() or cfg["builderImage"]
ks_share_id = ks_cfg.get("ANDROID_APP_SHARE_ID", "").strip()
arg_share_id = (cfg.get("shareId") or "").strip()
if ks_share_id and arg_share_id and ks_share_id != arg_share_id:
    raise SystemExit(
        f"ERROR: ANDROID_APP_SHARE_ID mismatch between keystore env ({ks_share_id!r}) and deployment arg ({arg_share_id!r})"
    )
effective_share_id = ks_share_id or arg_share_id
if not effective_share_id:
    raise SystemExit("ERROR: ANDROID_APP_SHARE_ID must be configured")

apk_prefix = ks_cfg.get("APK_FILENAME_PREFIX", "").strip() or "MikanHub"
hub_base_host = ks_cfg.get("HUB_BASE_HOST", "").strip().lower()
if not hub_base_host:
    raise SystemExit("ERROR: HUB_BASE_HOST must be set in keystore env to pin the production relay origin")
expected_relay_origin = f"https://{hub_base_host}"
effective_relay_url = (cfg.get("relayUrl") or "").strip().rstrip("/") or expected_relay_origin
if effective_relay_url != expected_relay_origin:
    raise SystemExit(f"ERROR: RELAY_URL ({effective_relay_url}) does not match keystore HUB_BASE_HOST origin ({expected_relay_origin})")

keystore_jks = os.path.join(canon_build, ks_file_name)
out_dir = os.path.join(canon_build, "out")
gradle_cache = os.path.join(canon_build, "gradle-cache")
lock_path = os.path.join(canon_build, ".release.lock")
publish_lock_path = os.path.join(canon_build, ".publish.lock")
state_file = os.path.join(canon_build, ".last-published-android.json")

for req in (keystore_env, keystore_jks):
    if not os.path.isfile(req):
        raise SystemExit(f"ERROR: Missing {req}")

def verify_deploy_lock_if_configured() -> None:
    dlp = str(cfg.get("deployLockPath") or "").strip()
    dlt = str(cfg.get("deployLockToken") or "").strip()
    if not dlp and not dlt:
        return
    if not dlp or not dlt:
        raise SystemExit("ERROR: Incomplete deploy lock fencing parameters")
    owner_p = dlp + ".owner.json"
    if os.path.islink(dlp) or not os.path.isfile(dlp) or not os.path.isfile(owner_p):
        raise SystemExit(f"ERROR: Deploy lock lost: missing lock or owner metadata at {dlp}")
    fp = open(dlp, "rb")
    try:
        try:
            fcntl.flock(fp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fp.fileno(), fcntl.LOCK_UN)
            raise SystemExit(f"ERROR: Deploy lock lost: lock file {dlp} is no longer held")
        except BlockingIOError:
            pass
    finally:
        fp.close()
    with open(owner_p, "r", encoding="utf-8") as f:
        owner = json.load(f)
    if not isinstance(owner, dict) or owner.get("token") != dlt:
        raise SystemExit("ERROR: Deploy lock lost: fencing token mismatch before Android release")
    pid = owner.get("pid")
    if type(pid) is not int or pid <= 0:
        raise SystemExit("ERROR: Deploy lock lost: invalid lock holder pid")
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        raise SystemExit(f"ERROR: Deploy lock lost: lock holder pid {pid} is dead")
    except PermissionError:
        pass


# Serialize concurrent manual/CI builds & releases on the VM
with open(lock_path, "a+b") as lock_fp:
    fcntl.flock(lock_fp.fileno(), fcntl.LOCK_EX)
    verify_deploy_lock_if_configured()

    helper_path = os.path.join(real_staging, ".publish-helper.py")
    import importlib.util as _ilu
    sys.dont_write_bytecode = True
    _hspec = _ilu.spec_from_file_location("android_publish_helper_remote", helper_path)
    _hmod = _ilu.module_from_spec(_hspec)
    _hspec.loader.exec_module(_hmod)

    ver_name = cfg["versionName"]
    base_ver_code = int(cfg["baseVersionCode"])
    eff_offset_raw = (cfg.get("versionCodeOffset") or "").strip() or (ks_cfg.get("ANDROID_VERSION_CODE_OFFSET") or "").strip()
    eff_override_raw = (cfg.get("versionCodeOverride") or "").strip() or (ks_cfg.get("ANDROID_VERSION_CODE_OVERRIDE") or "").strip()
    try:
        effective_ver_code, resolved_offset, resolved_override = _hmod.resolve_effective_version_code(
            base_ver_code,
            offset_raw=eff_offset_raw,
            override_raw=eff_override_raw,
        )
    except ValueError as exc:
        raise SystemExit(f"ERROR: {exc}") from exc
    ver_code = str(effective_ver_code)
    print(
        f"  [OK] Resolved Android version: v{ver_name} "
        f"(baseVersionCode={base_ver_code}, offset={resolved_offset}, "
        f"override={resolved_override if resolved_override is not None else 'none'}, "
        f"effectiveVersionCode={effective_ver_code})"
    )

    if not cfg["compileOnly"]:
        elig_cfg = {
            "pingvinDb": cfg["pingvinDb"],
            "uploadsDir": cfg["uploadsDir"],
            "shareId": effective_share_id,
            "versionName": ver_name,
            "versionCode": int(ver_code),
            "lockPath": publish_lock_path,
            "stateFile": state_file,
            "androidFingerprint": cfg["androidFingerprint"],
        }
        elig_b64 = base64.b64encode(json.dumps(elig_cfg).encode("utf-8")).decode("ascii")
        elig_proc = subprocess.run(
            ["python3", "-B", helper_path, "--check-eligibility-only", "--config-b64", elig_b64],
            capture_output=True,
            text=True,
        )
        if elig_proc.stdout:
            sys.stdout.write(elig_proc.stdout)
        if elig_proc.stderr:
            sys.stderr.write(elig_proc.stderr)
        if elig_proc.returncode != 0:
            raise SystemExit(elig_proc.returncode)
        if "ELIGIBILITY_OUTCOME=noop" in elig_proc.stdout:
            print(f"=== Android v{ver_name} (versionCode={ver_code}) already published (exact retry no-op); skipping rebuild & publish. ===")
            raise SystemExit(0)

    # Pre-sign certificate SHA-256 verification (never prints passwords)
    if expected_cert_sha256:
        pre_out = subprocess.check_output(
            [
                "sudo", "docker", "run", "--rm",
                "--env-file", keystore_env,
                "-v", f"{keystore_jks}:/keystore/{ks_file_name}:ro",
                builder_image,
                "bash", "-lc",
                f'PASS="${{ANDROID_KEYSTORE_PASS:-${{FAMILYHUB_KEYSTORE_PASS:-}}}}"; ALIAS="${{ANDROID_KEY_ALIAS:-${{FAMILYHUB_KEY_ALIAS:-}}}}"; printf "%s\\n" "$PASS" | keytool -list -v -keystore "/keystore/{ks_file_name}" ${{ALIAS:+-alias "$ALIAS"}} 2>/dev/null | grep -i "SHA256:"',
            ],
            text=True,
        )
        m_pre = re.search(r"SHA256:\s*([0-9A-Fa-f:]{64,95})", pre_out)
        actual_pre = re.sub(r"[^0-9a-fA-F]", "", m_pre.group(1)).lower() if m_pre else ""
        if actual_pre != expected_cert_sha256:
            raise SystemExit(
                f"ERROR: Pre-sign keystore certificate SHA-256 mismatch (got {actual_pre[:16]}..., expected {expected_cert_sha256[:16]}...)"
            )
        print("  [OK] Pre-sign keystore certificate SHA-256 pin verified.")

    log_file = os.path.join(canon_build, f"gradle-build-v{ver_name}.log")

    build_cmd = [
        "sudo", "docker", "run", "--rm",
        "--env-file", keystore_env,
        "-e", f"ANDROID_KEYSTORE=/keystore/{ks_file_name}",
        "-e", f"FAMILYHUB_KEYSTORE=/keystore/{ks_file_name}",
        "-e", f"ANDROID_VERSION_CODE_OFFSET={resolved_offset}",
    ]
    if resolved_override is not None:
        build_cmd.extend(["-e", f"ANDROID_VERSION_CODE_OVERRIDE={resolved_override}"])
    build_cmd.extend([
        "-v", f"{real_staging}:/work",
        "-v", f"{keystore_jks}:/keystore/{ks_file_name}:ro",
        "-v", f"{gradle_cache}:/root/.gradle",
        "-w", "/work",
        builder_image,
        "bash", "-lc",
        "gradle testDebugUnitTest assembleRelease --no-daemon && apksigner verify --print-certs app/build/outputs/apk/release/app-release.apk",
    ])
    with open(log_file, "wb") as lf:
        proc = subprocess.run(build_cmd, stdout=lf, stderr=subprocess.STDOUT)
    if proc.returncode != 0:
        sys.stderr.write(f"ERROR: Android release build/tests failed. Tail of {log_file}:\n")
        with open(log_file, "r", encoding="utf-8", errors="replace") as lf:
            lines = lf.readlines()
            sys.stderr.writelines(lines[-80:])
        raise SystemExit(1)

    apk_rel_dir = os.path.join(real_staging, "app", "build", "outputs", "apk", "release")
    built_apk = os.path.join(apk_rel_dir, "app-release.apk")
    if not os.path.isfile(built_apk) or os.path.getsize(built_apk) == 0:
        raise SystemExit(f"ERROR: Built APK not found or empty at {built_apk}")

    # Post-sign certificate SHA-256 verification on the actual signed APK
    certs_out = subprocess.check_output(
        ["sudo", "docker", "run", "--rm", "-v", f"{apk_rel_dir}:/apk:ro", builder_image, "apksigner", "verify", "--print-certs", "/apk/app-release.apk"],
        text=True,
    )
    m_post = re.search(r"SHA-256 digest:\s*([0-9a-fA-F]{64})", certs_out)
    actual_post = m_post.group(1).lower() if m_post else ""
    if expected_cert_sha256:
        if actual_post != expected_cert_sha256:
            raise SystemExit(
                f"ERROR: Post-sign APK certificate SHA-256 mismatch (got {actual_post[:16]}..., expected {expected_cert_sha256[:16]}...)"
            )
        print("  [OK] Post-sign APK certificate SHA-256 pin verified.")

    badging = subprocess.check_output(
        ["sudo", "docker", "run", "--rm", "-v", f"{apk_rel_dir}:/apk:ro", builder_image, "aapt2", "dump", "badging", "/apk/app-release.apk"],
        text=True,
    )
    m_pkg = re.search(r"package: name='([^']+)'", badging)
    m_code = re.search(r"versionCode='([0-9]+)'", badging)
    m_name = re.search(r"versionName='([^']+)'", badging)
    apk_pkg = m_pkg.group(1) if m_pkg else ""
    apk_code = m_code.group(1) if m_code else ""
    apk_ver = m_name.group(1) if m_name else ""

    if apk_pkg != expected_app_id or apk_code != ver_code or apk_ver != ver_name:
        raise SystemExit(
            f"ERROR: APK metadata mismatch: pkg={apk_pkg!r} versionCode={apk_code!r} versionName={apk_ver!r} "
            f"(expected {expected_app_id} / {ver_code} / {ver_name})"
        )

    apk_name = f"{apk_prefix}-v{ver_name}.apk"
    out_apk = os.path.join(out_dir, apk_name)
    tmp_out = f"{out_apk}.tmp"
    shutil.copyfile(built_apk, tmp_out)
    os.chmod(tmp_out, 0o644)
    os.replace(tmp_out, out_apk)

    h = hashlib.sha256()
    with open(out_apk, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    apk_sha256 = h.hexdigest()
    apk_size = os.path.getsize(out_apk)
    print(f"  [OK] Signed APK built & verified: {out_apk} ({apk_size} bytes, sha256={apk_sha256})")

    if cfg["compileOnly"]:
        print("  [INFO] --compile-only specified; skipping Pingvin DB & share publication.")
        raise SystemExit(0)

    verify_deploy_lock_if_configured()

    pub_cfg = {
        "pingvinDb": cfg["pingvinDb"],
        "uploadsDir": cfg["uploadsDir"],
        "shareId": effective_share_id,
        "apkPath": out_apk,
        "apkName": apk_name,
        "versionName": ver_name,
        "versionCode": int(ver_code),
        "apkSha256": apk_sha256,
        "lockPath": publish_lock_path,
        "stateFile": state_file,
        "verifyMode": "relay",
        "relayUrl": effective_relay_url,
        "expectedRelayOrigin": expected_relay_origin,
        "androidTree": cfg["androidTree"],
        "releaseScriptsHash": cfg["releaseScriptsHash"],
        "androidFingerprint": cfg["androidFingerprint"],
        "gitSha": cfg["gitSha"],
        "verifierUserId": cfg.get("verifierUserId", ""),
        "injectVerifyFailure": cfg["injectVerifyFailure"],
        "appName": ks_cfg.get("APP_NAME", "").strip(),
    }
    pub_cfg_b64 = base64.b64encode(json.dumps(pub_cfg).encode("utf-8")).decode("ascii")
    subprocess.run(["python3", "-B", helper_path, "--config-b64", pub_cfg_b64], check=True)
    print(f"=== Android v{ver_name} (versionCode={ver_code}) release complete! ===")
REMOTE_PY
