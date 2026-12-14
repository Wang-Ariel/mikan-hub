#!/usr/bin/env bash
# Shared checkout-based Android change detector for Gate 5 (android-build-ci) and Auto-CD deploy.
#
# Modes:
#   --mode pr --base-ref <ref>
#       Compares HEAD against <ref> (fails visibly if <ref> is unavailable).
#   --mode release --baseline-file <path>
#       Compares current checkout's android/ + release scripts fingerprint against a local baseline JSON.
#   --mode release --ssh-target <target> [--remote-build-dir <dir>]
#       Reads the last successfully published baseline (.last-published-android.json) from the deploy host.
#       Handles initial release explicitly (android_changed=true, baseline_status=initial) and
#       fails visibly if the host/baseline cannot be queried or is malformed.
#   --mode git-push --before-ref <sha>
#       Secret-free push-mode fallback for community CI when Auto-CD is disabled.
#       If <sha> is empty, all-zeros, or unavailable (e.g. initial commit), defaults to android_changed=true.
#
# Output: KEY=VALUE lines suitable for $GITHUB_OUTPUT or eval/parsing.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE=""
BASE_REF=""
BEFORE_REF=""
BASELINE_FILE=""
SSH_TARGET=""
DEPLOY_DIR="${DEPLOY_DIR:-/opt/orange-hub}"
REMOTE_BUILD_DIR="${REMOTE_BUILD_DIR:-${DEPLOY_DIR}/android-build}"
GITHUB_OUT="${GITHUB_OUTPUT:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode) MODE="${2:-}"; shift 2 ;;
    --base-ref) BASE_REF="${2:-}"; shift 2 ;;
    --before-ref) BEFORE_REF="${2:-}"; shift 2 ;;
    --baseline-file) BASELINE_FILE="${2:-}"; shift 2 ;;
    --ssh-target) SSH_TARGET="${2:-}"; shift 2 ;;
    --remote-build-dir) REMOTE_BUILD_DIR="${2:-}"; shift 2 ;;
    --repo) REPO_ROOT="${2:-}"; shift 2 ;;
    *) echo "ERROR: Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if command -v python3 >/dev/null 2>&1 && python3 -c 'pass' >/dev/null 2>&1; then
  PY_BIN="python3"
elif command -v python >/dev/null 2>&1 && python -c 'pass' >/dev/null 2>&1; then
  PY_BIN="python"
else
  echo "ERROR: No working python3/python interpreter found" >&2
  exit 1
fi

emit() {
  local key="$1"
  local val="$2"
  printf '%s=%s\n' "$key" "$val"
  if [ -n "$GITHUB_OUT" ]; then
    printf '%s=%s\n' "$key" "$val" >> "$GITHUB_OUT"
  fi
}

compute_fingerprint_at_ref() {
  local ref="$1"
  local tree_hash
  tree_hash="$(git -C "$REPO_ROOT" rev-parse --verify "${ref}:android" 2>/dev/null || echo "")"
  local rel_sh_hash
  rel_sh_hash="$(git -C "$REPO_ROOT" rev-parse --verify "${ref}:scripts/release-android.sh" 2>/dev/null || echo "absent")"
  local pub_py_hash
  pub_py_hash="$(git -C "$REPO_ROOT" rev-parse --verify "${ref}:scripts/android-publish-helper.py" 2>/dev/null || echo "absent")"
  printf '%s|%s|%s\n' "$tree_hash" "$rel_sh_hash" "$pub_py_hash"
}

HEAD_SHA="$(git -C "$REPO_ROOT" rev-parse --verify HEAD)"
IFS='|' read -r CUR_ANDROID_TREE CUR_REL_SH_HASH CUR_PUB_PY_HASH <<< "$(compute_fingerprint_at_ref HEAD)"
if [ -z "$CUR_ANDROID_TREE" ]; then
  echo "ERROR: HEAD does not contain android/ tree" >&2
  exit 1
fi
CUR_SCRIPTS_HASH="$(printf '%s:%s' "$CUR_REL_SH_HASH" "$CUR_PUB_PY_HASH" | "$PY_BIN" -B -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.read().encode()).hexdigest())')"
CUR_FINGERPRINT="${CUR_ANDROID_TREE}:${CUR_SCRIPTS_HASH}"

if [ "$MODE" = "pr" ]; then
  if [ -z "$BASE_REF" ] || [[ "$BASE_REF" =~ ^0+$ ]]; then
    echo "ERROR: --base-ref is required in pr mode and cannot be all-zeros" >&2
    exit 1
  fi
  if ! git -C "$REPO_ROOT" cat-file -e "${BASE_REF}^{commit}" 2>/dev/null; then
    echo "ERROR: PR base ref '${BASE_REF}' is unavailable in checkout (refusing to assume no change)" >&2
    exit 1
  fi

  IFS='|' read -r BASE_ANDROID_TREE BASE_REL_SH_HASH BASE_PUB_PY_HASH <<< "$(compute_fingerprint_at_ref "$BASE_REF")"
  BASE_SCRIPTS_HASH="$(printf '%s:%s' "$BASE_REL_SH_HASH" "$BASE_PUB_PY_HASH" | "$PY_BIN" -B -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.read().encode()).hexdigest())')"
  BASE_FINGERPRINT="${BASE_ANDROID_TREE}:${BASE_SCRIPTS_HASH}"

  ANDROID_CHANGED="false"
  if [ "$CUR_FINGERPRINT" != "$BASE_FINGERPRINT" ]; then
    ANDROID_CHANGED="true"
  fi

  emit "android_changed" "$ANDROID_CHANGED"
  emit "baseline_status" "pr_base"
  emit "version_base_ref" "$BASE_REF"
  emit "published_version_code" ""
  emit "version_code_offset" "0"
  emit "version_code_override" ""
  emit "android_tree" "$CUR_ANDROID_TREE"
  emit "release_scripts_hash" "$CUR_SCRIPTS_HASH"
  emit "android_fingerprint" "$CUR_FINGERPRINT"
  emit "git_sha" "$HEAD_SHA"
  exit 0
fi

if [ "$MODE" = "git-push" ]; then
  if [ -z "$BEFORE_REF" ] || [[ "$BEFORE_REF" =~ ^0+$ ]] || ! git -C "$REPO_ROOT" cat-file -e "${BEFORE_REF}^{commit}" 2>/dev/null; then
    emit "android_changed" "true"
    emit "baseline_status" "initial"
    emit "version_base_ref" ""
    emit "published_version_code" ""
    emit "version_code_offset" "0"
    emit "version_code_override" ""
    emit "android_tree" "$CUR_ANDROID_TREE"
    emit "release_scripts_hash" "$CUR_SCRIPTS_HASH"
    emit "android_fingerprint" "$CUR_FINGERPRINT"
    emit "git_sha" "$HEAD_SHA"
    exit 0
  fi

  IFS='|' read -r BASE_ANDROID_TREE BASE_REL_SH_HASH BASE_PUB_PY_HASH <<< "$(compute_fingerprint_at_ref "$BEFORE_REF")"
  BASE_SCRIPTS_HASH="$(printf '%s:%s' "$BASE_REL_SH_HASH" "$BASE_PUB_PY_HASH" | "$PY_BIN" -B -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.read().encode()).hexdigest())')"
  BASE_FINGERPRINT="${BASE_ANDROID_TREE}:${BASE_SCRIPTS_HASH}"

  ANDROID_CHANGED="false"
  if [ "$CUR_FINGERPRINT" != "$BASE_FINGERPRINT" ]; then
    ANDROID_CHANGED="true"
  fi

  emit "android_changed" "$ANDROID_CHANGED"
  emit "baseline_status" "git_before"
  emit "version_base_ref" "$BEFORE_REF"
  emit "published_version_code" ""
  emit "version_code_offset" "0"
  emit "version_code_override" ""
  emit "android_tree" "$CUR_ANDROID_TREE"
  emit "release_scripts_hash" "$CUR_SCRIPTS_HASH"
  emit "android_fingerprint" "$CUR_FINGERPRINT"
  emit "git_sha" "$HEAD_SHA"
  exit 0
fi

if [ "$MODE" = "release" ]; then
  BASELINE_JSON=""
  BASELINE_EXISTS="0"
  VER_CODE_OFFSET="0"
  VER_CODE_OVERRIDE=""

  if [ -n "$BASELINE_FILE" ]; then
    if [ -f "$BASELINE_FILE" ]; then
      BASELINE_EXISTS="1"
      BASELINE_JSON="$(cat "$BASELINE_FILE")"
    elif [ -e "$BASELINE_FILE" ]; then
      echo "ERROR: Baseline path exists but is not a regular file: $BASELINE_FILE" >&2
      exit 1
    fi
    LOCAL_VER_META="$("$PY_BIN" -B -c '
import os, re, sys
d = os.path.dirname(os.path.abspath(sys.argv[1]))
off_val, ovr_val = "0", ""
for name in (".keystore-v2.env", ".keystore.env"):
    p = os.path.join(d, name)
    if os.path.isfile(p):
        with open(p, "r", encoding="utf-8") as ef:
            for raw in ef:
                s = raw.strip()
                if not s or s.startswith("#") or "=" not in s:
                    continue
                k, v = s.split("=", 1)
                k = k.strip()
                v = v.strip().strip("\"").strip("\x27")
                if k == "ANDROID_VERSION_CODE_OFFSET":
                    off_val = v or "0"
                elif k == "ANDROID_VERSION_CODE_OVERRIDE":
                    ovr_val = v
        break
if not re.match(r"^[0-9]+$", off_val) or int(off_val) > 2147483647:
    raise ValueError(f"Invalid ANDROID_VERSION_CODE_OFFSET in keystore env: {off_val!r}")
if ovr_val and (not re.match(r"^[1-9][0-9]*$", ovr_val) or int(ovr_val) > 2147483647):
    raise ValueError(f"Invalid ANDROID_VERSION_CODE_OVERRIDE in keystore env: {ovr_val!r}")
print(f"{off_val}|{ovr_val}")
' "$BASELINE_FILE")" || {
      echo "ERROR: Malformed ANDROID_VERSION_CODE_OFFSET/OVERRIDE in local keystore env" >&2
      exit 1
    }
    IFS='|' read -r VER_CODE_OFFSET VER_CODE_OVERRIDE <<< "$LOCAL_VER_META"
  elif [ -n "$SSH_TARGET" ]; then
    # Pass remote build directory safely as base64 data (zero remote shell interpolation)
    # Read ONLY baseline JSON and the two non-secret integer keys (OFFSET/OVERRIDE) from keystore env.
    BUILD_DIR_B64="$(printf '%s' "$REMOTE_BUILD_DIR" | "$PY_BIN" -B -c 'import base64,sys; print(base64.b64encode(sys.stdin.read().encode()).decode())')"
    SSH_OPTS_STR="${SSH_OPTS:--o BatchMode=yes -o ConnectTimeout=20}"
    read -r -a SSH_OPTS_ARR <<< "$SSH_OPTS_STR"
    REMOTE_OUT="$(ssh "${SSH_OPTS_ARR[@]}" "$SSH_TARGET" "python3 -B - '$BUILD_DIR_B64'" << 'REMOTE_DETECT_PY'
import base64, json, os, re, sys
d = base64.b64decode(sys.argv[1]).decode("utf-8")
off_val, ovr_val = "0", ""
for name in (".keystore-v2.env", ".keystore.env"):
    kp = os.path.join(d, name)
    if os.path.isfile(kp):
        with open(kp, "r", encoding="utf-8") as ef:
            for raw in ef:
                s = raw.strip()
                if not s or s.startswith("#") or "=" not in s:
                    continue
                k, v = s.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k == "ANDROID_VERSION_CODE_OFFSET":
                    off_val = v or "0"
                elif k == "ANDROID_VERSION_CODE_OVERRIDE":
                    ovr_val = v
        break
if not re.match(r"^[0-9]+$", off_val) or int(off_val) > 2147483647:
    raise SystemExit(f"Invalid ANDROID_VERSION_CODE_OFFSET in remote keystore env: {off_val!r}")
if ovr_val and (not re.match(r"^[1-9][0-9]*$", ovr_val) or int(ovr_val) > 2147483647):
    raise SystemExit(f"Invalid ANDROID_VERSION_CODE_OVERRIDE in remote keystore env: {ovr_val!r}")
p = os.path.join(d, ".last-published-android.json")
res = {"exists": False, "baseline": None, "offset": off_val, "override": ovr_val}
if os.path.exists(p):
    res["exists"] = True
    with open(p, "r", encoding="utf-8") as bf:
        res["baseline"] = bf.read()
print(json.dumps(res))
REMOTE_DETECT_PY
)" || {
        echo "ERROR: Failed to query published Android baseline on ${SSH_TARGET} (refusing to assume no change)" >&2
        exit 1
      }
    REMOTE_META="$("$PY_BIN" -B -c '
import json, sys
obj = json.loads(sys.stdin.read())
print(("1" if obj.get("exists") else "0") + "|" + str(obj.get("offset") or "0") + "|" + str(obj.get("override") or ""))
' <<< "$REMOTE_OUT")" || {
      echo "ERROR: Unexpected baseline response from ${SSH_TARGET}" >&2
      exit 1
    }
    IFS='|' read -r BASELINE_EXISTS VER_CODE_OFFSET VER_CODE_OVERRIDE <<< "$REMOTE_META"
    if [ "$BASELINE_EXISTS" = "1" ]; then
      BASELINE_JSON="$("$PY_BIN" -B -c 'import json,sys; print(json.loads(sys.stdin.read()).get("baseline") or "")' <<< "$REMOTE_OUT")"
    fi
  else
    echo "ERROR: release mode requires --baseline-file or --ssh-target" >&2
    exit 2
  fi

  if [ "$BASELINE_EXISTS" = "0" ]; then
    echo "No published Android baseline found (initial release); scheduling Android build & release." >&2
    emit "android_changed" "true"
    emit "baseline_status" "initial"
    emit "version_base_ref" ""
    emit "published_version_code" ""
    emit "version_code_offset" "$VER_CODE_OFFSET"
    emit "version_code_override" "$VER_CODE_OVERRIDE"
    emit "android_tree" "$CUR_ANDROID_TREE"
    emit "release_scripts_hash" "$CUR_SCRIPTS_HASH"
    emit "android_fingerprint" "$CUR_FINGERPRINT"
    emit "git_sha" "$HEAD_SHA"
    exit 0
  fi

  PARSED="$("$PY_BIN" -B -c '
import json, sys
data = json.loads(sys.stdin.read())
if not isinstance(data, dict):
    raise ValueError("baseline JSON must be an object")
fp = str(data.get("androidFingerprint") or "").strip()
tree = str(data.get("androidTree") or "").strip()
git_sha = str(data.get("gitSha") or "").strip()
ver_code = data.get("versionCode")
if not fp or not tree:
    raise ValueError("baseline JSON missing androidFingerprint or androidTree")
if not isinstance(ver_code, int) or ver_code <= 0:
    raise ValueError("baseline JSON missing valid positive integer versionCode")
print(f"{fp}|{tree}|{git_sha}|{ver_code}")
' <<< "$BASELINE_JSON")" || {
    echo "ERROR: Malformed published Android baseline JSON (refusing to assume no change)" >&2
    exit 1
  }

  IFS='|' read -r PUB_FINGERPRINT PUB_TREE PUB_GIT_SHA PUB_VER_CODE <<< "$PARSED"

  ANDROID_CHANGED="false"
  if [ "$CUR_FINGERPRINT" != "$PUB_FINGERPRINT" ]; then
    ANDROID_CHANGED="true"
  fi

  # Also compare resolved effective versionCode (accounting for ANDROID_VERSION_CODE_OFFSET / OVERRIDE)
  # against the published baseline so offset-only or override-only bumps schedule a release and lower codes fail fast.
  CUR_EFF_VER_CODE=""
  GRADLE_FILE_IN_REPO="${REPO_ROOT}/android/app/build.gradle.kts"
  if [ -f "$GRADLE_FILE_IN_REPO" ]; then
    EFF_OFF_INPUT="${ANDROID_VERSION_CODE_OFFSET:-$VER_CODE_OFFSET}"
    EFF_OVR_INPUT="${ANDROID_VERSION_CODE_OVERRIDE:-$VER_CODE_OVERRIDE}"
    CUR_EFF_VER_CODE="$("$PY_BIN" -B -c '
import re, sys
gradle_path, off_raw, ovr_raw = sys.argv[1], sys.argv[2].strip(), sys.argv[3].strip()
with open(gradle_path, "r", encoding="utf-8") as gf:
    text = gf.read()
m_base = re.search(r"^\s*val\s+baseVersionCode\s*=\s*([0-9]+)\b", text, re.MULTILINE)
if not m_base:
    m_base = re.search(r"^\s*versionCode\s*=\s*([0-9]+)\b", text, re.MULTILINE)
if not m_base:
    print("")
    raise SystemExit(0)
base_vc = int(m_base.group(1))
if base_vc <= 0 or base_vc > 2147483647:
    raise ValueError(f"Invalid base versionCode in build.gradle.kts: {base_vc}")
if ovr_raw:
    if not re.match(r"^[1-9][0-9]*$", ovr_raw) or int(ovr_raw) > 2147483647:
        raise ValueError(f"Invalid ANDROID_VERSION_CODE_OVERRIDE: {ovr_raw!r}")
    eff = int(ovr_raw)
else:
    off_str = off_raw or "0"
    if not re.match(r"^[0-9]+$", off_str) or int(off_str) > 2147483647:
        raise ValueError(f"Invalid ANDROID_VERSION_CODE_OFFSET: {off_str!r}")
    eff = base_vc + int(off_str)
    if eff <= 0 or eff > 2147483647:
        raise ValueError(f"Computed effective versionCode out of range: {eff}")
print(eff)
' "$GRADLE_FILE_IN_REPO" "$EFF_OFF_INPUT" "$EFF_OVR_INPUT")" || {
      echo "ERROR: Failed to resolve effective Android versionCode from build.gradle.kts" >&2
      exit 1
    }
    if [ -n "$CUR_EFF_VER_CODE" ]; then
      if [ "$CUR_EFF_VER_CODE" -lt "$PUB_VER_CODE" ]; then
        echo "ERROR: Resolved Android versionCode (${CUR_EFF_VER_CODE}) is lower than published baseline (${PUB_VER_CODE}); refusing downgrade/stale release." >&2
        exit 1
      fi
      if [ "$CUR_EFF_VER_CODE" -gt "$PUB_VER_CODE" ]; then
        ANDROID_CHANGED="true"
      fi
    fi
  fi

  VERSION_BASE_REF=""
  if [ -n "$PUB_GIT_SHA" ] && git -C "$REPO_ROOT" cat-file -e "${PUB_GIT_SHA}^{commit}" 2>/dev/null; then
    VERSION_BASE_REF="$PUB_GIT_SHA"
  fi

  emit "android_changed" "$ANDROID_CHANGED"
  emit "baseline_status" "published"
  emit "version_base_ref" "$VERSION_BASE_REF"
  emit "published_version_code" "$PUB_VER_CODE"
  emit "effective_version_code" "$CUR_EFF_VER_CODE"
  emit "version_code_offset" "$VER_CODE_OFFSET"
  emit "version_code_override" "$VER_CODE_OVERRIDE"
  emit "android_tree" "$CUR_ANDROID_TREE"
  emit "release_scripts_hash" "$CUR_SCRIPTS_HASH"
  emit "android_fingerprint" "$CUR_FINGERPRINT"
  emit "git_sha" "$HEAD_SHA"
  exit 0
fi

echo "ERROR: --mode must be 'pr' or 'release'" >&2
exit 2
