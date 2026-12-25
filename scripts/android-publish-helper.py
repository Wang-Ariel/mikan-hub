#!/usr/bin/env python3
"""
Transactional Android APK publisher for Pingvin Share with:
- Exclusive file locking (serializes manual & CI releases)
- Durable release journal & crash-recovery reconciliation under the lock
- Authoritative live publication state re-check under the lock (monotonic versionCode, exact-retry no-op)
- Strict canonical SQLite admin check (typeof(isAdmin)='integer' AND isAdmin=1)
- Consistent SQLite online backup API (WAL-safe)
- Pinned HTTPS relay origin, redirect-free verification, exact download path, and least-privilege verifier identity
- Retention of prior DB rows and APK bytes until BOTH verification AND baseline recording are durable
- Conditional rollback (only when live rows still match this release's candidate)
"""
import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import shutil
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

PLACEHOLDER_HOSTS = frozenset({"example.com", "example.org", "example.net", "localhost"})
FQDN_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")

SHARE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
VER_NAME_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+$")
DESC_VER_CODE_RE = re.compile(r"\bversionCode=([0-9]+)\b")
DESC_SHA256_RE = re.compile(r"\bsha256=([0-9a-fA-F]{64})\b")
BASE_VER_CODE_RE = re.compile(r"^\s*(?:val\s+)?baseVersionCode\s*=\s*([0-9]+)\b", re.MULTILINE)
LITERAL_VER_CODE_RE = re.compile(r"^\s*versionCode\s*=\s*([0-9]+)\b", re.MULTILINE)
LITERAL_VER_NAME_RE = re.compile(r'^\s*versionName\s*=\s*"([^"]+)"', re.MULTILINE)
NONNEG_INT_RE = re.compile(r"^[0-9]+$")
POS_INT_RE = re.compile(r"^[1-9][0-9]*$")
MAX_ANDROID_VERSION_CODE = 2147483647
# Pingvin increments Share.views on live APK download verification; exclude it from
# concurrent-modification snapshot comparisons so verification downloads never false-alarm.
VOLATILE_SHARE_COMPARE_COLS = frozenset({"views"})


def parse_gradle_version_defaults(gradle_text: str) -> tuple:
    """Parse (version_name, base_version_code) from android/app/build.gradle.kts."""
    m_name = LITERAL_VER_NAME_RE.search(gradle_text)
    if not m_name:
        raise ValueError("Could not parse versionName from build.gradle.kts")
    ver_name = m_name.group(1).strip()
    if not VER_NAME_RE.match(ver_name):
        raise ValueError(f"Invalid versionName in build.gradle.kts: {ver_name!r}")

    m_base = BASE_VER_CODE_RE.search(gradle_text) or LITERAL_VER_CODE_RE.search(gradle_text)
    if not m_base:
        raise ValueError("Could not parse baseVersionCode or literal versionCode from build.gradle.kts")
    base_code = int(m_base.group(1))
    if base_code <= 0 or base_code > MAX_ANDROID_VERSION_CODE:
        raise ValueError(f"Invalid base versionCode in build.gradle.kts: {base_code!r}")
    return ver_name, base_code


def resolve_effective_version_code(
    base_version_code: int,
    *,
    offset_raw: str = "",
    override_raw: str = "",
) -> tuple:
    """
    Resolve (effective_version_code, normalized_offset, normalized_override) matching
    android/app/build.gradle.kts rules:
      - offset_raw (default "0") must be a non-negative 32-bit integer
      - override_raw (optional) must be a positive 32-bit integer and takes precedence over base + offset
    """
    if type(base_version_code) is not int or base_version_code <= 0 or base_version_code > MAX_ANDROID_VERSION_CODE:
        raise ValueError(f"Invalid base_version_code: {base_version_code!r}")

    off_s = str(offset_raw if offset_raw is not None else "").strip()
    if not off_s:
        off_s = "0"
    if not NONNEG_INT_RE.match(off_s):
        raise ValueError(
            f"Invalid ANDROID_VERSION_CODE_OFFSET: {offset_raw!r} (must be a non-negative integer)"
        )
    offset = int(off_s)
    if offset < 0 or offset > MAX_ANDROID_VERSION_CODE:
        raise ValueError(
            f"Invalid ANDROID_VERSION_CODE_OFFSET: {offset_raw!r} (out of 32-bit range)"
        )

    ovr_s = str(override_raw if override_raw is not None else "").strip()
    if ovr_s:
        if not POS_INT_RE.match(ovr_s):
            raise ValueError(
                f"Invalid ANDROID_VERSION_CODE_OVERRIDE: {override_raw!r} (must be a positive integer)"
            )
        override = int(ovr_s)
        if override <= 0 or override > MAX_ANDROID_VERSION_CODE:
            raise ValueError(
                f"Invalid ANDROID_VERSION_CODE_OVERRIDE: {override_raw!r} (out of 32-bit range)"
            )
        return override, offset, override

    effective = base_version_code + offset
    if effective <= 0 or effective > MAX_ANDROID_VERSION_CODE:
        raise ValueError(
            f"Computed versionCode out of valid positive 32-bit range: base={base_version_code} + offset={offset}"
        )
    return effective, offset, None


def normalize_share_snapshot_for_compare(share_full):
    if not isinstance(share_full, dict):
        return None
    return {k: v for k, v in share_full.items() if k not in VOLATILE_SHARE_COMPARE_COLS}


def share_snapshots_match(a, b) -> bool:
    na = normalize_share_snapshot_for_compare(a)
    nb = normalize_share_snapshot_for_compare(b)
    return na is not None and nb is not None and na == nb


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def has_unsafe_url_chars(raw: str) -> bool:
    for ch in raw:
        if ord(ch) <= 0x20 or ord(ch) == 0x7F or ch == "\\":
            return True
    return False


def effective_port(scheme: str, port):
    if port is not None:
        return int(port)
    return 443 if scheme == "https" else 80


def _normalize_production_origin(raw_url: str):
    if not isinstance(raw_url, str) or not raw_url.strip():
        raise ValueError("Empty verification origin URL")
    trimmed = raw_url.strip()
    if has_unsafe_url_chars(trimmed):
        raise ValueError(f"Unsafe characters in verification origin URL: {raw_url!r}")
    parsed = urllib.parse.urlsplit(trimmed)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Refusing userinfo in verification URL")
    if parsed.query or parsed.fragment:
        raise ValueError("Refusing query or fragment in verification base origin URL")
    if parsed.path not in ("", "/"):
        raise ValueError(f"Refusing non-root path in verification base origin URL: {parsed.path!r}")
    if scheme != "https":
        raise ValueError(f"Production verifier requires HTTPS origin, got scheme {scheme!r}")
    if (
        not host
        or not FQDN_RE.match(host)
        or host in PLACEHOLDER_HOSTS
        or host.endswith(".example.com")
        or host.endswith(".example.org")
        or host.endswith(".example.net")
        or host.endswith(".example.test")
    ):
        raise ValueError(f"Production verifier requires a real HTTPS FQDN host, refusing {host!r}")
    if parsed.port not in (None, 443):
        raise ValueError(f"Production verifier refuses non-443 port: {parsed.port!r}")
    return f"https://{host}", ("https", host, 443)


def validate_origin_url(raw_url: str, *, require_production_relay: bool = False, expected_origin: str = ""):
    if require_production_relay:
        norm_origin, origin_tuple = _normalize_production_origin(raw_url)
        pin = (expected_origin or os.environ.get("EXPECTED_RELAY_URL", "")).strip()
        if not pin:
            raise ValueError(
                "Production verifier requires an explicit expectedRelayOrigin or EXPECTED_RELAY_URL pin"
            )
        exp_norm, _ = _normalize_production_origin(pin)
        if norm_origin != exp_norm:
            raise ValueError(f"Production verifier pinned to {exp_norm!r}, refusing origin {norm_origin!r}")
        return norm_origin, origin_tuple

    if not isinstance(raw_url, str) or not raw_url.strip():
        raise ValueError("Empty verification origin URL")
    trimmed = raw_url.strip()
    if has_unsafe_url_chars(trimmed):
        raise ValueError(f"Unsafe characters in verification origin URL: {raw_url!r}")
    parsed = urllib.parse.urlsplit(trimmed)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Refusing userinfo in verification URL")
    if parsed.query or parsed.fragment:
        raise ValueError("Refusing query or fragment in verification base origin URL")
    if parsed.path not in ("", "/"):
        raise ValueError(f"Refusing non-root path in verification base origin URL: {parsed.path!r}")
    if scheme not in ("http", "https") or not host:
        raise ValueError(f"Invalid verification base origin URL: {raw_url!r}")
    port = effective_port(scheme, parsed.port)
    default_p = 443 if scheme == "https" else 80
    norm_origin = f"{scheme}://{host}" if port == default_p else f"{scheme}://{host}:{port}"
    return norm_origin, (scheme, host, port)


def validate_latest_url(latest_url: str, expected_origin_tuple: tuple) -> str:
    if not isinstance(latest_url, str) or not latest_url.strip():
        raise ValueError("Empty latest metadata URL")
    trimmed = latest_url.strip()
    if has_unsafe_url_chars(trimmed):
        raise ValueError(f"Unsafe characters in latest URL: {latest_url!r}")
    parsed = urllib.parse.urlsplit(trimmed)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Refusing userinfo in latest URL")
    if (scheme, host, effective_port(scheme, parsed.port)) != expected_origin_tuple:
        raise ValueError(f"Latest URL origin mismatch: {latest_url!r}")
    if parsed.path != "/api/family/app/latest" or parsed.query or parsed.fragment:
        raise ValueError(f"Unexpected latest metadata endpoint path: {latest_url!r}")
    return trimmed


def validate_exact_download_url(
    raw_download_url: str,
    expected_share_id: str,
    expected_file_id: str,
    base_origin: str,
    expected_origin_tuple: tuple,
) -> str:
    if not isinstance(raw_download_url, str) or not raw_download_url:
        raise RuntimeError("Missing downloadUrl in latest metadata response")
    if has_unsafe_url_chars(raw_download_url):
        raise RuntimeError(f"Refusing downloadUrl with unsafe characters: {raw_download_url!r}")
    if raw_download_url.startswith("//") or "://" in raw_download_url:
        raise RuntimeError(f"Refusing non-relative downloadUrl: {raw_download_url!r}")

    parsed = urllib.parse.urlsplit(raw_download_url)
    if parsed.scheme or parsed.netloc or parsed.fragment:
        raise RuntimeError(f"Refusing non-canonical downloadUrl: {raw_download_url!r}")

    expected_path = f"/api/shares/{expected_share_id}/files/{expected_file_id}"
    decoded_path = urllib.parse.unquote(parsed.path)
    if parsed.path != expected_path or decoded_path != expected_path:
        raise RuntimeError(
            f"Unexpected downloadUrl path: {parsed.path!r} (expected exact {expected_path!r})"
        )
    if parsed.query not in ("", "download=true"):
        raise RuntimeError(
            f"Unexpected downloadUrl query: {parsed.query!r} (allowed '' or 'download=true')"
        )

    full_dl_url = base_origin.rstrip("/") + raw_download_url
    full_parsed = urllib.parse.urlsplit(full_dl_url)
    full_scheme = (full_parsed.scheme or "").lower()
    full_host = (full_parsed.hostname or "").lower()
    if full_parsed.username is not None or full_parsed.password is not None:
        raise RuntimeError("Refusing userinfo in resolved download URL")
    if (full_scheme, full_host, effective_port(full_scheme, full_parsed.port)) != expected_origin_tuple:
        raise RuntimeError(f"Resolved download URL escaped expected origin: {full_dl_url!r}")
    if full_parsed.path != expected_path or urllib.parse.unquote(full_parsed.path) != expected_path:
        raise RuntimeError(f"Resolved download URL path mismatch: {full_parsed.path!r}")
    return full_dl_url


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Fail-closed redirect blocker so authenticated verification NEVER forwards Cookie across redirects."""

    def _reject(self, code, headers):
        loc = headers.get("Location") if headers else None
        raise RuntimeError(f"Refused HTTP {code} redirect during release verification (Location={loc!r})")

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self._reject(code, headers)

    def http_error_301(self, req, fp, code, msg, headers):
        self._reject(code, headers)

    def http_error_302(self, req, fp, code, msg, headers):
        self._reject(code, headers)

    def http_error_303(self, req, fp, code, msg, headers):
        self._reject(code, headers)

    def http_error_307(self, req, fp, code, msg, headers):
        self._reject(code, headers)

    def http_error_308(self, req, fp, code, msg, headers):
        self._reject(code, headers)


def build_no_redirect_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(NoRedirectHandler())


def is_canonical_admin(user_id, is_admin_val, is_admin_type) -> bool:
    return (
        user_id is not None
        and is_admin_type == "integer"
        and type(is_admin_val) is int
        and is_admin_val == 1
    )


class ExclusiveFileLock:
    def __init__(self, lock_path: str, timeout_sec: float = 300.0):
        self.lock_path = lock_path
        self.timeout_sec = timeout_sec
        self._fp = None

    def __enter__(self):
        os.makedirs(os.path.dirname(os.path.abspath(self.lock_path)), exist_ok=True)
        self._fp = open(self.lock_path, "a+b")
        deadline = time.monotonic() + self.timeout_sec
        if os.name == "nt":
            import msvcrt

            while True:
                try:
                    self._fp.seek(0)
                    msvcrt.locking(self._fp.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"Timed out waiting for release lock {self.lock_path}")
                    time.sleep(0.1)
        else:
            import fcntl

            while True:
                try:
                    fcntl.flock(self._fp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"Timed out waiting for release lock {self.lock_path}")
                    time.sleep(0.2)
        return self

    def __exit__(self, exc_type, exc, tb):
        if self._fp is not None:
            try:
                if os.name == "nt":
                    import msvcrt

                    self._fp.seek(0)
                    msvcrt.locking(self._fp.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(self._fp.fileno(), fcntl.LOCK_UN)
            except Exception:
                pass
            try:
                self._fp.close()
            except Exception:
                pass
            self._fp = None


def sqlite_online_backup(src_db_path: str, dst_backup_path: str) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(dst_backup_path)), exist_ok=True)
    if os.path.exists(dst_backup_path):
        os.remove(dst_backup_path)
    src = sqlite3.connect(src_db_path, timeout=30)
    try:
        dst = sqlite3.connect(dst_backup_path, timeout=30)
        try:
            src.backup(dst)
            dst.commit()
        finally:
            dst.close()
    finally:
        src.close()


def validate_safe_dir(path_str: str, label: str) -> str:
    if not path_str or "\x00" in path_str or "\n" in path_str:
        raise ValueError(f"Invalid {label}: empty or contains unsafe characters")
    if os.path.islink(path_str):
        raise ValueError(f"Refusing symlink for {label}: {path_str}")
    real = os.path.realpath(path_str)
    if not os.path.isdir(real):
        raise ValueError(f"Missing directory for {label}: {real}")
    return real


def verify_live_via_http(
    latest_url: str,
    download_base_url: str,
    cookie_header: str,
    expected_ver_name: str,
    expected_ver_code: int,
    expected_sha256: str,
    expected_share_id: str,
    expected_file_id: str,
    *,
    require_production_relay: bool = False,
    expected_relay_origin: str = "",
) -> None:
    norm_origin, origin_tuple = validate_origin_url(
        download_base_url,
        require_production_relay=require_production_relay,
        expected_origin=expected_relay_origin,
    )
    safe_latest_url = validate_latest_url(latest_url, origin_tuple)
    opener = build_no_redirect_opener()

    req = urllib.request.Request(
        safe_latest_url,
        headers={"Cookie": cookie_header, "Accept": "application/json"},
    )
    with opener.open(req, timeout=20) as resp:
        if resp.status != 200:
            raise RuntimeError(f"Latest endpoint returned HTTP {resp.status}")
        data = json.loads(resp.read().decode("utf-8"))

    if not data.get("available"):
        raise RuntimeError(f"Latest endpoint returned available=false: {data}")
    if data.get("version") != expected_ver_name:
        raise RuntimeError(f"Version mismatch: expected {expected_ver_name}, got {data.get('version')}")
    if int(data.get("versionCode", 0)) != int(expected_ver_code):
        raise RuntimeError(f"versionCode mismatch: expected {expected_ver_code}, got {data.get('versionCode')}")
    if str(data.get("sha256", "")).lower() != expected_sha256.lower():
        raise RuntimeError(f"SHA-256 mismatch in metadata: expected {expected_sha256}, got {data.get('sha256')}")

    raw_download_url = data.get("downloadUrl", "")
    full_dl_url = validate_exact_download_url(
        raw_download_url=raw_download_url,
        expected_share_id=expected_share_id,
        expected_file_id=expected_file_id,
        base_origin=norm_origin,
        expected_origin_tuple=origin_tuple,
    )

    dl_req = urllib.request.Request(full_dl_url, headers={"Cookie": cookie_header})
    h = hashlib.sha256()
    dl_bytes = 0
    with opener.open(dl_req, timeout=120) as dl_resp:
        if dl_resp.status != 200:
            raise RuntimeError(f"Live APK download returned HTTP {dl_resp.status}")
        while True:
            chunk = dl_resp.read(65536)
            if not chunk:
                break
            h.update(chunk)
            dl_bytes += len(chunk)
    dl_sha = h.hexdigest()
    if dl_sha != expected_sha256.lower():
        raise RuntimeError(f"Live downloaded APK SHA-256 mismatch: expected {expected_sha256}, got {dl_sha}")
    print(
        f"  [PASS] Live metadata + APK download verified: v{expected_ver_name} "
        f"(code={expected_ver_code}, bytes={dl_bytes}, sha256={dl_sha[:12]}...)"
    )


def mint_hs256_jwt_from_pingvin_db(db_path: str, verifier_user_id: str = "") -> str:
    """Mint a short-lived least-privilege (strictly non-admin) verifier JWT from Pingvin DB."""
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=15)
    try:
        cur = conn.cursor()
        sec_row = cur.execute(
            "SELECT value, defaultValue FROM Config WHERE category='internal' AND name='jwtSecret'"
        ).fetchone()
        if verifier_user_id:
            user_row = cur.execute(
                "SELECT id, email, isAdmin, typeof(isAdmin) FROM User WHERE id = ? AND typeof(isAdmin) = 'integer' AND isAdmin = 0 LIMIT 1",
                (verifier_user_id,),
            ).fetchone()
        else:
            user_row = cur.execute(
                "SELECT id, email, isAdmin, typeof(isAdmin) FROM User WHERE typeof(isAdmin) = 'integer' AND isAdmin = 0 ORDER BY id ASC LIMIT 1"
            ).fetchone()
    finally:
        conn.close()
    secret = (sec_row[0] or sec_row[1]) if sec_row else ""
    if not secret:
        raise RuntimeError("Missing jwtSecret in Pingvin DB for post-release verification")
    if not user_row or user_row[3] != "integer" or type(user_row[2]) is not int or user_row[2] != 0:
        raise RuntimeError(
            "Missing canonical non-admin verifier user in Pingvin DB "
            "(refusing to mint a privileged admin cookie for release verification)"
        )

    def b64u(raw: bytes) -> str:
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")

    now = int(time.time())
    header = b64u(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
    payload = b64u(
        json.dumps(
            {"sub": user_row[0], "email": user_row[1], "isAdmin": False, "iat": now, "exp": now + 60},
            separators=(",", ":"),
        ).encode("utf-8")
    )
    sig = b64u(hmac.new(secret.encode("utf-8"), f"{header}.{payload}".encode("ascii"), hashlib.sha256).digest())
    return f"{header}.{payload}.{sig}"


def verify_live_via_relay(
    db_path: str,
    relay_url: str,
    expected_ver_name: str,
    expected_ver_code: int,
    expected_sha256: str,
    expected_share_id: str,
    expected_file_id: str,
    verifier_user_id: str = "",
    expected_relay_origin: str = "",
) -> None:
    # Pin production verifier strictly to the exact HTTPS relay origin BEFORE minting any cookie!
    norm_origin, _ = validate_origin_url(
        relay_url,
        require_production_relay=True,
        expected_origin=expected_relay_origin,
    )
    token = mint_hs256_jwt_from_pingvin_db(db_path, verifier_user_id=verifier_user_id)
    verify_live_via_http(
        latest_url=f"{norm_origin}/api/family/app/latest",
        download_base_url=norm_origin,
        cookie_header=f"access_token={token}",
        expected_ver_name=expected_ver_name,
        expected_ver_code=expected_ver_code,
        expected_sha256=expected_sha256,
        expected_share_id=expected_share_id,
        expected_file_id=expected_file_id,
        require_production_relay=True,
        expected_relay_origin=norm_origin,
    )
    opener = build_no_redirect_opener()
    with opener.open(f"{norm_origin}/api/family/health", timeout=15) as hresp:
        if hresp.status != 200:
            raise RuntimeError(f"Public health check returned HTTP {hresp.status}")
        hdata = json.loads(hresp.read().decode("utf-8"))
        if not isinstance(hdata, dict) or hdata.get("ok") is not True:
            raise RuntimeError(f"Public health check did not return ok=true: {hdata}")


def fsync_dir(dir_path: str) -> None:
    """Fsync a directory on POSIX so renames/unlinks inside it survive crash/reboot."""
    real_dir = os.path.abspath(dir_path)
    if os.name == "nt":
        return
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    fd = os.open(real_dir, flags)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_write_json(path: str, payload: dict) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    tmp_path = f"{path}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2, sort_keys=True)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
        fsync_dir(parent)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
        raise


def parse_share_metadata(description: str):
    desc = str(description or "")
    m_code = DESC_VER_CODE_RE.search(desc)
    m_sha = DESC_SHA256_RE.search(desc)
    ver_code = int(m_code.group(1)) if m_code else 0
    sha = m_sha.group(1).lower() if m_sha else ""
    return ver_code, sha


def encode_sql_val(val) -> dict:
    if val is None:
        return {"t": "null", "v": None}
    if isinstance(val, bool) or isinstance(val, int):
        return {"t": "int", "v": int(val)}
    if isinstance(val, float):
        return {"t": "float", "v": float(val)}
    if isinstance(val, str):
        return {"t": "text", "v": val}
    if isinstance(val, (bytes, bytearray, memoryview)):
        return {"t": "blob", "v": base64.b64encode(bytes(val)).decode("ascii")}
    return {"t": "text", "v": str(val)}


def decode_sql_val(entry: dict):
    t = entry.get("t")
    v = entry.get("v")
    if t == "null":
        return None
    if t == "int":
        return int(v)
    if t == "float":
        return float(v)
    if t == "blob":
        return base64.b64decode(str(v).encode("ascii"))
    return v


def quote_sql_ident(name: str) -> str:
    return '"' + str(name).replace('"', '""') + '"'


def snapshot_share_and_files(cur: sqlite3.Cursor, share_id: str) -> tuple:
    """Capture COMPLETE typed column snapshots of the Share row and all File rows for share_id."""
    share_cols = [c[1] for c in cur.execute("PRAGMA table_info(Share)").fetchall()]
    share_sql = f"SELECT {', '.join(quote_sql_ident(c) for c in share_cols)} FROM Share WHERE id = ?"
    srow = cur.execute(share_sql, (share_id,)).fetchone()
    if srow is None:
        return (None, [])
    share_full = {col: encode_sql_val(val) for col, val in zip(share_cols, srow)}

    file_cols = [c[1] for c in cur.execute("PRAGMA table_info(File)").fetchall()]
    file_sql = f"SELECT {', '.join(quote_sql_ident(c) for c in file_cols)} FROM File WHERE shareId = ? ORDER BY id ASC"
    frows = cur.execute(file_sql, (share_id,)).fetchall()
    files_full = [{col: encode_sql_val(val) for col, val in zip(file_cols, fr)} for fr in frows]
    return (share_full, files_full)


def extract_files_from_snapshot(files_full: list, share_id: str) -> list:
    """Derive summary/cleanup file records directly from the complete typed File snapshot."""
    derived = []
    for frow in files_full:
        if not isinstance(frow, dict):
            continue
        fid = decode_sql_val(frow["id"]) if "id" in frow else ""
        created_at = decode_sql_val(frow["createdAt"]) if "createdAt" in frow else 0
        fname = decode_sql_val(frow["name"]) if "name" in frow else ""
        fsize = decode_sql_val(frow["size"]) if "size" in frow else ""
        fshare = decode_sql_val(frow["shareId"]) if "shareId" in frow else share_id
        derived.append(
            {
                "id": str(fid or ""),
                "createdAt": created_at,
                "name": str(fname or ""),
                "size": str(fsize or ""),
                "shareId": str(fshare or share_id),
            }
        )
    return derived


def extract_cleanup_file_ids(files_full, fallback_files=None) -> list:
    """Derive sorted file IDs for cleanup from the complete File snapshot (with legacy fallback)."""
    ids = []
    if isinstance(files_full, list):
        for frow in files_full:
            if isinstance(frow, dict) and "id" in frow:
                fid = str(decode_sql_val(frow["id"]) or "")
                if fid:
                    ids.append(fid)
    elif isinstance(fallback_files, list):
        for frow in fallback_files:
            if isinstance(frow, dict):
                fid = str(frow.get("id") or "")
                if fid:
                    ids.append(fid)
    return sorted(set(ids))


def read_live_db_share_state(db_path: str, share_id: str) -> dict:
    """
    Capture Share, File, and creator User admin state in ONE SQLite read transaction so
    eligibility, admin validation, cleanup IDs, and BEGIN IMMEDIATE comparison all use the
    exact same consistent snapshot.
    """
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=30)
    conn.isolation_level = None
    in_tx = False
    try:
        cur = conn.cursor()
        cur.execute("BEGIN DEFERRED")
        in_tx = True

        share_full, files_full = snapshot_share_and_files(cur, share_id)
        if share_full is None:
            return {"exists": False}

        def _col(key, default=None):
            return decode_sql_val(share_full[key]) if key in share_full else default

        creator_id = _col("creatorId")
        user_row = None
        if creator_id is not None:
            user_row = cur.execute(
                "SELECT id, isAdmin, typeof(isAdmin) FROM User WHERE id = ?",
                (creator_id,),
            ).fetchone()

        files = extract_files_from_snapshot(files_full, share_id)
        desc = _col("description", "")
        ver_code, sha = parse_share_metadata(desc)
        return {
            "exists": True,
            "creatorId": creator_id,
            "creatorUserId": user_row[0] if user_row else None,
            "creatorIsAdmin": user_row[1] if user_row else None,
            "creatorIsAdminType": user_row[2] if user_row else None,
            "name": _col("name"),
            "description": desc,
            "createdAt": _col("createdAt"),
            "uploadLocked": _col("uploadLocked"),
            "isZipReady": _col("isZipReady"),
            "versionCode": ver_code,
            "sha256": sha,
            "files": files,
            "shareFull": share_full,
            "filesFull": files_full,
        }
    finally:
        if in_tx:
            try:
                conn.execute("COMMIT")
            except Exception:
                try:
                    conn.execute("ROLLBACK")
                except Exception:
                    pass
        conn.close()


def conditional_rollback_db(
    db_path: str,
    share_id: str,
    candidate_file_id: str,
    candidate_share_desc: str,
    prev_share: dict,
    prev_files: list,
    candidate_share_full: dict = None,
    candidate_files_full: list = None,
    prev_share_full: dict = None,
    prev_files_full: list = None,
) -> bool:
    """
    Restore previous Share/File rows ONLY if BOTH the complete candidate snapshot AND
    complete previous snapshot are present AND the live DB Share + File state still
    matches this release's exact candidate snapshot across all columns.
    Fails closed (returns False) if any full snapshot required for rollback is absent.
    """
    if (
        not isinstance(candidate_share_full, dict)
        or not isinstance(candidate_files_full, list)
        or not isinstance(prev_share_full, dict)
        or not isinstance(prev_files_full, list)
    ):
        return False

    conn = sqlite3.connect(db_path, timeout=30)
    conn.isolation_level = None
    try:
        cur = conn.cursor()
        share_cols = [c[1] for c in cur.execute("PRAGMA table_info(Share)").fetchall()]
        file_cols = [c[1] for c in cur.execute("PRAGMA table_info(File)").fetchall()]
        cur.execute("BEGIN IMMEDIATE")
        live_share_full, live_files_full = snapshot_share_and_files(cur, share_id)
        if live_share_full is None:
            cur.execute("ROLLBACK")
            return False

        if not share_snapshots_match(live_share_full, candidate_share_full) or live_files_full != candidate_files_full:
            cur.execute("ROLLBACK")
            return False

        cur.execute("DELETE FROM File WHERE shareId = ?", (share_id,))
        for frow in prev_files_full:
            cols = [c for c in file_cols if c in frow]
            placeholders = ", ".join("?" for _ in cols)
            col_list = ", ".join(quote_sql_ident(c) for c in cols)
            vals = [decode_sql_val(frow[c]) for c in cols]
            cur.execute(f"INSERT INTO File ({col_list}) VALUES ({placeholders})", vals)

        update_cols = [
            c for c in share_cols
            if c != "id" and c not in VOLATILE_SHARE_COMPARE_COLS and c in prev_share_full
        ]
        set_clause = ", ".join(f"{quote_sql_ident(c)} = ?" for c in update_cols)
        vals = [decode_sql_val(prev_share_full[c]) for c in update_cols] + [share_id]
        cur.execute(f"UPDATE Share SET {set_clause} WHERE id = ?", vals)
        cur.execute("COMMIT")
        return True
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except Exception:
            pass
        raise
    finally:
        conn.close()


def safe_remove_share_file(real_share_dir: str, file_id: str) -> None:
    if not file_id or not SHARE_ID_RE.match(file_id):
        return
    target = os.path.join(real_share_dir, file_id)
    if os.path.islink(target):
        return
    if os.path.isfile(target):
        real_target = os.path.realpath(target)
        if os.path.dirname(real_target) == real_share_dir:
            try:
                os.remove(real_target)
            except OSError:
                pass


DEFAULT_APP_NAME = "Mikan Hub"
# Historical brand names (incl. the pre-rename "Orange Hub") are not custom names.
LEGACY_APP_NAMES = {"family hub", "family file relay", "pingvin share", "orange hub"}


def resolve_app_name(raw) -> str:
    """Display name for the APK share title; matches family-hub/server.js CANONICAL_APP_NAME."""
    name = str(raw or "").strip()
    return DEFAULT_APP_NAME if not name or name.lower() in LEGACY_APP_NAMES else name


def resolve_journal_path(cfg: dict) -> str:
    explicit = str(cfg.get("journalFile") or "").strip()
    if explicit:
        return explicit
    anchor = str(cfg.get("stateFile") or cfg["lockPath"])
    base_dir = os.path.dirname(os.path.abspath(anchor))
    return os.path.join(base_dir, f".publish-journal-{cfg['shareId']}.json")


def build_state_payload_from_candidate(cand: dict, share_id: str) -> dict:
    return {
        "versionName": str(cand.get("versionName") or ""),
        "versionCode": int(cand.get("versionCode") or 0),
        "sha256": str(cand.get("sha256") or "").lower(),
        "shareId": share_id,
        "fileId": str(cand.get("fileId") or ""),
        "androidFingerprint": str(cand.get("androidFingerprint") or "").strip(),
        "androidTree": str(cand.get("androidTree") or ""),
        "releaseScriptsHash": str(cand.get("releaseScriptsHash") or ""),
        "gitSha": str(cand.get("gitSha") or ""),
        "publishedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }


def baseline_matches_candidate(state_data, cand: dict, share_id: str) -> bool:
    if not isinstance(state_data, dict) or not isinstance(cand, dict):
        return False
    cand_file_id = str(cand.get("fileId") or "")
    cand_sha = str(cand.get("sha256") or "").lower()
    cand_ver_name = str(cand.get("versionName") or "")
    try:
        cand_ver_code = int(cand.get("versionCode") or 0)
    except (TypeError, ValueError):
        return False
    if not cand_file_id or not cand_sha or cand_ver_code <= 0:
        return False
    if str(state_data.get("shareId") or "") != share_id:
        return False
    if str(state_data.get("fileId") or "") != cand_file_id:
        return False
    if state_data.get("versionCode") != cand_ver_code:
        return False
    if str(state_data.get("versionName") or "") != cand_ver_name:
        return False
    if str(state_data.get("sha256") or "").lower() != cand_sha:
        return False
    cand_fp = str(cand.get("androidFingerprint") or "").strip()
    state_fp = str(state_data.get("androidFingerprint") or "").strip()
    if cand_fp and state_fp != cand_fp:
        return False
    return True


def candidate_apk_intact(real_share_dir: str, cand: dict) -> bool:
    cand_file_id = str(cand.get("fileId") or "")
    cand_sha = str(cand.get("sha256") or "").lower()
    if not cand_file_id or not SHARE_ID_RE.match(cand_file_id) or not SHA256_RE.match(cand_sha):
        return False
    disk_p = os.path.join(real_share_dir, cand_file_id)
    if os.path.islink(disk_p) or not os.path.isfile(disk_p):
        return False
    return sha256_file(disk_p) == cand_sha


def live_db_matches_snapshot(
    live: dict,
    share_full,
    files_full,
) -> bool:
    """Strictly compare live DB Share + File rows against a complete typed snapshot (excluding volatile Share.views; fails closed if absent)."""
    if not live.get("exists"):
        return False
    if not isinstance(share_full, dict) or not isinstance(files_full, list):
        return False
    return share_snapshots_match(live.get("shareFull"), share_full) and live.get("filesFull") == files_full


def query_referenced_file_ids(cur: sqlite3.Cursor, file_ids: list) -> set:
    """Return the subset of file_ids currently referenced by any live row in the File table."""
    clean_ids = [str(fid) for fid in file_ids if fid]
    if not clean_ids:
        return set()
    placeholders = ", ".join("?" for _ in clean_ids)
    rows = cur.execute(
        f"SELECT id FROM File WHERE id IN ({placeholders})",
        clean_ids,
    ).fetchall()
    return {str(r[0]) for r in rows if r and r[0] is not None}


def run_under_immediate_snapshot_guard(
    db_path: str,
    share_id: str,
    expected_share_full,
    expected_files_full,
    action_fn,
) -> tuple:
    """
    Hold a SQLite BEGIN IMMEDIATE transaction while re-verifying that the complete live
    Share + File snapshot still matches expected_share_full/expected_files_full and
    executing action_fn. Prevents concurrent DB writers from racing with baseline
    persistence or finalization.
    """
    if not isinstance(expected_share_full, dict) or not isinstance(expected_files_full, list):
        return (False, None)
    conn = sqlite3.connect(db_path, timeout=30)
    conn.isolation_level = None
    in_tx = False
    try:
        cur = conn.cursor()
        cur.execute("BEGIN IMMEDIATE")
        in_tx = True
        live_share_full, live_files_full = snapshot_share_and_files(cur, share_id)
        matched = (
            live_share_full is not None
            and share_snapshots_match(live_share_full, expected_share_full)
            and live_files_full == expected_files_full
        )
        if not matched:
            cur.execute("ROLLBACK")
            in_tx = False
            return (False, None)
        result = action_fn(cur)
        cur.execute("ROLLBACK")
        in_tx = False
        return (True, result)
    finally:
        if in_tx:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
        conn.close()


def cleanup_superseded_files_under_immediate_guard(
    db_path: str,
    share_id: str,
    real_share_dir: str,
    keep_file_id: str,
    cleanup_file_ids: list,
    *,
    expected_share_full=None,
    expected_files_full=None,
) -> tuple:
    """
    Re-verify the exact complete live SQLite Share + File snapshot inside BEGIN IMMEDIATE
    and ensure NO file ID scheduled for deletion is referenced anywhere in the live File
    table BEFORE unlinking superseded APK bytes. Returns (status, skipped_referenced_ids)
    where status is 'cleaned', 'snapshot_mismatch', or 'referenced_live_file'.
    """
    if not isinstance(expected_share_full, dict) or not isinstance(expected_files_full, list):
        return ("snapshot_mismatch", [])
    candidates_to_delete = [
        str(oid) for oid in (cleanup_file_ids or []) if oid and str(oid) != str(keep_file_id or "")
    ]
    conn = sqlite3.connect(db_path, timeout=30)
    conn.isolation_level = None
    in_tx = False
    try:
        cur = conn.cursor()
        cur.execute("BEGIN IMMEDIATE")
        in_tx = True
        live_share_full, live_files_full = snapshot_share_and_files(cur, share_id)

        matched = (
            live_share_full is not None
            and share_snapshots_match(live_share_full, expected_share_full)
            and live_files_full == expected_files_full
        )

        if not matched:
            cur.execute("ROLLBACK")
            in_tx = False
            return ("snapshot_mismatch", [])

        referenced = query_referenced_file_ids(cur, candidates_to_delete)
        live_share_ids = {f["id"] for f in extract_files_from_snapshot(live_files_full, share_id)}
        protected = referenced | live_share_ids

        removed_any = False
        skipped_referenced = []
        for oid in candidates_to_delete:
            if oid in protected:
                skipped_referenced.append(oid)
                continue
            safe_remove_share_file(real_share_dir, oid)
            removed_any = True
        if removed_any:
            fsync_dir(real_share_dir)

        cur.execute("ROLLBACK")
        in_tx = False
        if skipped_referenced:
            return ("referenced_live_file", sorted(skipped_referenced))
        return ("cleaned", [])
    finally:
        if in_tx:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
        conn.close()


def reconcile_interrupted_journal(
    journal_path: str,
    db_path: str,
    real_share_dir: str,
    share_id: str,
    state_file: str = "",
) -> None:
    if not os.path.exists(journal_path):
        return

    try:
        with open(journal_path, "r", encoding="utf-8") as f:
            journal = json.load(f)
    except Exception as exc:
        raise RuntimeError(f"Corrupted release journal at {journal_path}: {exc}") from exc

    if not isinstance(journal, dict) or journal.get("shareId") != share_id:
        raise RuntimeError(f"Release journal at {journal_path} has mismatched shareId")

    phase = journal.get("phase")
    cand = journal.get("candidate") or {}
    prev_share = journal.get("prevShare") or {}
    prev_files = journal.get("prevFiles") or []
    prev_share_full = journal.get("prevShareFull")
    prev_files_full = journal.get("prevFilesFull")
    cand_share_full = journal.get("candidateShareFull")
    cand_files_full = journal.get("candidateFilesFull")
    cand_file_id = str(cand.get("fileId") or "")
    cand_desc = str(cand.get("shareDesc") or "")
    prev_file_ids = extract_cleanup_file_ids(prev_files_full, prev_files)
    journal_dir = os.path.dirname(os.path.abspath(journal_path))

    effective_state_file = str(journal.get("stateFile") or state_file or "").strip()
    state_data = read_state_file(effective_state_file) if effective_state_file else None
    baseline_is_cand = baseline_matches_candidate(state_data, cand, share_id)

    live = read_live_db_share_state(db_path, share_id)
    if not live.get("exists"):
        raise RuntimeError(f"Cannot reconcile journal: share {share_id!r} missing from DB")

    has_full_cand = isinstance(cand_share_full, dict) and isinstance(cand_files_full, list)
    has_full_prev = isinstance(prev_share_full, dict) and isinstance(prev_files_full, list)
    live_is_cand = live_db_matches_snapshot(live, cand_share_full, cand_files_full)
    live_is_prev = live_db_matches_snapshot(live, prev_share_full, prev_files_full)

    if live_is_cand and live_is_prev:
        raise RuntimeError(
            f"Ambiguous release journal ({journal_path}, phase={phase}): "
            "previous and candidate snapshots are indistinguishable; failing closed"
        )

    # Case 1: Post-verification / finalizing / baseline-written boundary (including crash right after baseline write)
    if phase in ("verified_finalizing", "verified_baseline_recorded") or (
        phase == "committed" and baseline_is_cand
    ):
        if not has_full_cand:
            raise RuntimeError(
                f"Cannot safely reconcile legacy release journal ({journal_path}, phase={phase}): "
                "complete candidate Share and File snapshot missing; failing closed and retaining "
                "APK bytes and journal for explicit reconciliation"
            )

        if live_is_cand and candidate_apk_intact(real_share_dir, cand):
            # Ensure candidate APK directory entry is durable BEFORE baseline/cleanup finalization
            fsync_dir(real_share_dir)
            if effective_state_file:
                def _sync_baseline(_cur):
                    if not baseline_is_cand:
                        payload = journal.get("statePayload") or build_state_payload_from_candidate(cand, share_id)
                        atomic_write_json(effective_state_file, payload)
                    else:
                        # Ensure an already-replaced baseline file's directory entry is durable before deleting old APK bytes
                        fsync_dir(os.path.dirname(os.path.abspath(effective_state_file)))

                matched_base, _ = run_under_immediate_snapshot_guard(
                    db_path=db_path,
                    share_id=share_id,
                    expected_share_full=cand_share_full,
                    expected_files_full=cand_files_full,
                    action_fn=_sync_baseline,
                )
                if not matched_base:
                    raise RuntimeError(
                        f"Concurrent modification detected on Share or File rows during journal recovery "
                        f"before baseline sync ({journal_path}, phase={phase}); "
                        "preserving live rows, baseline, journal, and superseded APK bytes"
                    )
            if phase != "verified_baseline_recorded":
                journal["phase"] = "verified_baseline_recorded"
                atomic_write_json(journal_path, journal)

            cleanup_status, skipped_refs = cleanup_superseded_files_under_immediate_guard(
                db_path=db_path,
                share_id=share_id,
                real_share_dir=real_share_dir,
                keep_file_id=cand_file_id,
                cleanup_file_ids=prev_file_ids,
                expected_share_full=cand_share_full,
                expected_files_full=cand_files_full,
            )
            if cleanup_status == "snapshot_mismatch":
                raise RuntimeError(
                    f"Concurrent modification detected on Share or File rows during journal recovery "
                    f"before superseded APK cleanup ({journal_path}); preserving journal and old APK bytes"
                )
            if skipped_refs:
                print(
                    f"  [RECONCILE WARN] Preserved live-referenced file ID(s) during superseded APK cleanup: {skipped_refs}",
                    file=sys.stderr,
                )
            os.remove(journal_path)
            fsync_dir(journal_dir)
            print(
                f"  [RECONCILE OK] Resumed and finalized verified release "
                f"(candidate fileId={cand_file_id}, baseline synced, superseded APK cleaned)."
            )
            return

        if phase == "verified_baseline_recorded" and int(live.get("versionCode") or 0) > int(cand.get("versionCode") or 0):
            if not has_full_prev:
                raise RuntimeError(
                    f"Cannot safely perform deferred cleanup for legacy journal ({journal_path}, phase={phase}): "
                    "complete previous Share and File snapshot missing; failing closed and retaining "
                    "APK bytes and journal for explicit reconciliation"
                )
            admitted_share_full = live.get("shareFull")
            admitted_files_full = live.get("filesFull")
            if not isinstance(admitted_share_full, dict) or not isinstance(admitted_files_full, list):
                raise RuntimeError(
                    f"Cannot safely perform deferred cleanup ({journal_path}): "
                    "complete live Share and File snapshot unavailable; preserving journal and old APK bytes"
                )
            cleanup_status, skipped_refs = cleanup_superseded_files_under_immediate_guard(
                db_path=db_path,
                share_id=share_id,
                real_share_dir=real_share_dir,
                keep_file_id=cand_file_id,
                cleanup_file_ids=prev_file_ids,
                expected_share_full=admitted_share_full,
                expected_files_full=admitted_files_full,
            )
            if cleanup_status == "snapshot_mismatch":
                raise RuntimeError(
                    f"Concurrent modification detected during deferred superseded APK cleanup ({journal_path}); "
                    "preserving journal and old APK bytes"
                )
            if skipped_refs:
                print(
                    f"  [RECONCILE WARN] Preserved live-referenced file ID(s) during deferred APK cleanup: {skipped_refs}",
                    file=sys.stderr,
                )
            os.remove(journal_path)
            fsync_dir(journal_dir)
            print("  [RECONCILE OK] Completed deferred cleanup of superseded APK bytes for verified release.")
            return

        if phase == "verified_finalizing" and not baseline_is_cand and live_is_prev:
            if cand_file_id and cand_file_id not in prev_file_ids:
                cleanup_status, _ = cleanup_superseded_files_under_immediate_guard(
                    db_path=db_path,
                    share_id=share_id,
                    real_share_dir=real_share_dir,
                    keep_file_id="",
                    cleanup_file_ids=[cand_file_id],
                    expected_share_full=prev_share_full,
                    expected_files_full=prev_files_full,
                )
                if cleanup_status == "snapshot_mismatch":
                    raise RuntimeError(
                        f"Concurrent modification detected while cleaning unpersisted candidate ({journal_path}); "
                        "preserving journal and candidate bytes"
                    )
            os.remove(journal_path)
            fsync_dir(journal_dir)
            print(
                f"  [RECONCILE OK] Cleaned up unpersisted candidate artifact after failed finalization "
                f"(candidate fileId={cand_file_id})."
            )
            return

        raise RuntimeError(
            f"Cannot safely reconcile finalizing journal ({journal_path}, phase={phase}): "
            f"live DB/APK/baseline state diverged (live_is_cand={live_is_cand}, baseline_is_cand={baseline_is_cand})"
        )

    # Case 2: Unverified prepared/committing/committed release where baseline has NOT been written for this candidate
    if phase in ("prepared", "committing", "committed"):
        if live_is_prev:
            if cand_file_id and cand_file_id not in prev_file_ids:
                cleanup_status, _ = cleanup_superseded_files_under_immediate_guard(
                    db_path=db_path,
                    share_id=share_id,
                    real_share_dir=real_share_dir,
                    keep_file_id="",
                    cleanup_file_ids=[cand_file_id],
                    expected_share_full=prev_share_full,
                    expected_files_full=prev_files_full,
                )
                if cleanup_status == "snapshot_mismatch":
                    raise RuntimeError(
                        f"Concurrent modification detected while cleaning interrupted pre-commit artifact "
                        f"({journal_path}); preserving journal and candidate bytes"
                    )
            os.remove(journal_path)
            fsync_dir(journal_dir)
            print(
                f"  [RECONCILE OK] Cleaned up interrupted pre-commit release artifact "
                f"(candidate fileId={cand_file_id})."
            )
            return

        if not has_full_cand or not has_full_prev:
            raise RuntimeError(
                f"Cannot safely roll back interrupted release journal ({journal_path}, phase={phase}): "
                "complete candidate/previous snapshot missing; failing closed and preserving live rows, journal, and candidate bytes"
            )

        if live_is_cand:
            rolled = conditional_rollback_db(
                db_path=db_path,
                share_id=share_id,
                candidate_file_id=cand_file_id,
                candidate_share_desc=cand_desc,
                prev_share=prev_share,
                prev_files=prev_files,
                candidate_share_full=cand_share_full,
                candidate_files_full=cand_files_full,
                prev_share_full=prev_share_full,
                prev_files_full=prev_files_full,
            )
            if not rolled:
                raise RuntimeError(
                    "Conditional rollback during journal reconciliation aborted because live Share/File rows changed; "
                    "preserving live rows, journal, and candidate bytes"
                )
            if cand_file_id and cand_file_id not in prev_file_ids:
                cleanup_status, _ = cleanup_superseded_files_under_immediate_guard(
                    db_path=db_path,
                    share_id=share_id,
                    real_share_dir=real_share_dir,
                    keep_file_id="",
                    cleanup_file_ids=[cand_file_id],
                    expected_share_full=prev_share_full,
                    expected_files_full=prev_files_full,
                )
                if cleanup_status == "snapshot_mismatch":
                    raise RuntimeError(
                        f"Concurrent modification detected after rollback before candidate cleanup ({journal_path}); "
                        "preserving journal and candidate bytes"
                    )
            os.remove(journal_path)
            fsync_dir(journal_dir)
            print(
                f"  [RECONCILE OK] Rolled back interrupted unverified release "
                f"(candidate fileId={cand_file_id}) and restored previous share state."
            )
            return

        live_file_ids = sorted(f["id"] for f in live.get("files", []))
        raise RuntimeError(
            f"Interrupted release journal ({journal_path}, phase={phase}) does not match live DB rows "
            f"(live files={live_file_ids!r}); preserving live rows, journal, and candidate bytes"
        )

    raise RuntimeError(f"Unsupported release journal phase in {journal_path}: {phase!r}")


def read_state_file(state_file: str):
    if not state_file or not os.path.exists(state_file):
        return None
    try:
        with open(state_file, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception as exc:
        raise RuntimeError(f"Malformed published baseline file {state_file}: {exc}") from exc
    if not isinstance(data, dict):
        raise RuntimeError(f"Published baseline file {state_file} must be a JSON object")
    vc = data.get("versionCode")
    if type(vc) is not int or vc <= 0:
        raise RuntimeError(f"Published baseline file {state_file} has invalid versionCode: {vc!r}")
    return data


def evaluate_release_eligibility(
    db_path: str,
    real_share_dir: str,
    share_id: str,
    state_file: str,
    ver_name: str,
    ver_code: int,
    android_fingerprint: str,
    *,
    live: dict = None,
) -> tuple:
    """
    Evaluate release eligibility from a single consistent SQLite read snapshot (captured under lock)
    and the durable stateFile. Returns (action, message) where action in {"publish", "noop", "reject"}.
    """
    if live is None:
        live = read_live_db_share_state(db_path, share_id)
    if not live.get("exists"):
        return ("reject", f"Share '{share_id}' not found in Pingvin DB")

    state_data = read_state_file(state_file)
    live_db_code = int(live.get("versionCode") or 0)
    state_code = int(state_data["versionCode"]) if state_data else 0
    effective_live_code = max(live_db_code, state_code)

    if ver_code < effective_live_code:
        return (
            "reject",
            f"Stale release rejected: candidate versionCode={ver_code} < live published versionCode={effective_live_code} "
            f"(db={live_db_code}, baseline={state_code})",
        )

    if effective_live_code > 0 and ver_code == effective_live_code:
        cand_fp = (android_fingerprint or "").strip()
        state_fp = str((state_data or {}).get("androidFingerprint") or "").strip()
        state_ver_name = str((state_data or {}).get("versionName") or "").strip()
        state_sha = str((state_data or {}).get("sha256") or "").strip().lower()
        live_sha = str(live.get("sha256") or "").strip().lower()
        live_files = live.get("files") or []

        live_apk_intact = False
        if live_db_code == ver_code and len(live_files) >= 1 and live_sha:
            for lf in live_files:
                fid = str(lf.get("id") or "")
                fname = str(lf.get("name") or "").lower()
                if fname.endswith(".apk") and SHARE_ID_RE.match(fid):
                    disk_p = os.path.join(real_share_dir, fid)
                    if os.path.isfile(disk_p) and not os.path.islink(disk_p):
                        if sha256_file(disk_p) == live_sha and (not state_sha or state_sha == live_sha):
                            live_apk_intact = True
                            break

        if (
            state_data is not None
            and state_code == ver_code
            and cand_fp
            and state_fp
            and cand_fp == state_fp
            and state_ver_name == ver_name
            and live_apk_intact
        ):
            return (
                "noop",
                f"Exact retry no-op: v{ver_name} (versionCode={ver_code}, fingerprint={cand_fp[:16]}...) is already live",
            )

        return (
            "reject",
            f"Same-versionCode release rejected: versionCode={ver_code} is already live with a different or unverified source fingerprint "
            f"(candidate_fp={cand_fp[:16] or 'none'}, live_fp={state_fp[:16] or 'none'}, db_code={live_db_code}, baseline_code={state_code})",
        )

    return ("publish", f"Eligible release: versionCode {effective_live_code} -> {ver_code}")


def publish_release(cfg: dict, *, check_eligibility_only: bool = False, reconcile_only: bool = False) -> str:
    db_path = cfg["pingvinDb"]
    uploads_dir = validate_safe_dir(cfg["uploadsDir"], "uploadsDir")
    share_id = cfg["shareId"]
    lock_path = cfg["lockPath"]
    state_file = str(cfg.get("stateFile") or "").strip()
    journal_path = resolve_journal_path(cfg)

    if not SHARE_ID_RE.match(share_id):
        raise ValueError(f"Invalid shareId (must be single safe path component): {share_id!r}")

    share_dir = os.path.join(uploads_dir, share_id)
    if os.path.islink(share_dir):
        raise ValueError(f"Refusing symlink share directory: {share_dir}")
    os.makedirs(share_dir, exist_ok=True)
    real_share_dir = os.path.realpath(share_dir)
    if os.path.dirname(real_share_dir) != uploads_dir:
        raise ValueError(f"Share directory escaped uploadsDir: {real_share_dir}")

    if reconcile_only:
        with ExclusiveFileLock(lock_path):
            reconcile_interrupted_journal(
                journal_path, db_path, real_share_dir, share_id, state_file=state_file
            )
        return "reconciled"

    ver_name = str(cfg["versionName"])
    ver_code = int(cfg["versionCode"])
    android_fingerprint = str(cfg.get("androidFingerprint") or "").strip()

    if not VER_NAME_RE.match(ver_name):
        raise ValueError(f"Invalid versionName: {ver_name!r}")
    if ver_code <= 0:
        raise ValueError(f"Invalid versionCode: {ver_code!r}")

    if not check_eligibility_only:
        apk_path = cfg["apkPath"]
        apk_name = cfg["apkName"]
        expected_sha256 = str(cfg["apkSha256"]).lower()
        inject_verify_failure = bool(cfg.get("injectVerifyFailure", False))
        inject_crash_after_commit = bool(cfg.get("injectCrashAfterCommit", False))
        inject_crash_right_after_sqlite_commit = bool(cfg.get("injectCrashRightAfterSqliteCommit", False))
        inject_baseline_write_failure = bool(cfg.get("injectBaselineWriteFailure", False))
        inject_crash_after_baseline_write = bool(cfg.get("injectCrashAfterBaselineWrite", False))

        if not SHA256_RE.match(expected_sha256):
            raise ValueError(f"Invalid apkSha256: {expected_sha256!r}")
        if not os.path.isfile(apk_path):
            raise ValueError(f"APK file not found: {apk_path}")

        actual_src_sha = sha256_file(apk_path)
        if actual_src_sha != expected_sha256:
            raise RuntimeError(f"Source APK SHA-256 mismatch: expected {expected_sha256}, got {actual_src_sha}")
        apk_size = os.path.getsize(apk_path)

        # Fail fast on pinned production relay origin BEFORE acquiring lock or touching DB
        verify_mode = cfg.get("verifyMode", "relay")
        if verify_mode == "relay":
            validate_origin_url(
                cfg.get("relayUrl", ""),
                require_production_relay=True,
                expected_origin=str(cfg.get("expectedRelayOrigin") or ""),
            )
        elif verify_mode == "http":
            _, origin_tuple = validate_origin_url(cfg.get("verifyDownloadBaseUrl", ""), require_production_relay=False)
            validate_latest_url(cfg.get("verifyLatestUrl", ""), origin_tuple)
        else:
            raise ValueError(f"Unsupported verifyMode: {verify_mode}")

    with ExclusiveFileLock(lock_path):
        journal_dir = os.path.dirname(os.path.abspath(journal_path))

        # 0. Reconcile any interrupted release journal before checking eligibility or modifying live state
        reconcile_interrupted_journal(
            journal_path, db_path, real_share_dir, share_id, state_file=state_file
        )

        # 1. Capture ONE consistent SQLite read-transaction snapshot (Share + File + creator User) under the lock
        #    and reuse this EXACT snapshot for eligibility, admin validation, cleanup IDs, and BEGIN IMMEDIATE comparison (R3-B2).
        pre_live = read_live_db_share_state(db_path, share_id)
        action, reason = evaluate_release_eligibility(
            db_path=db_path,
            real_share_dir=real_share_dir,
            share_id=share_id,
            state_file=state_file,
            ver_name=ver_name,
            ver_code=ver_code,
            android_fingerprint=android_fingerprint,
            live=pre_live,
        )
        if action == "reject":
            raise RuntimeError(reason)
        if action == "noop":
            print(f"  [NO-OP] {reason}")
            return "noop"
        if check_eligibility_only:
            print(f"  [ELIGIBLE] {reason}")
            return "publish"

        # 2. Validate Share creator is a canonical SQLite admin (typeof='integer' AND value=1) from that SAME snapshot
        if not pre_live.get("exists"):
            raise RuntimeError(f"Share '{share_id}' not found in Pingvin DB")
        if not is_canonical_admin(
            pre_live.get("creatorUserId"),
            pre_live.get("creatorIsAdmin"),
            pre_live.get("creatorIsAdminType"),
        ):
            raise RuntimeError(
                f"Share '{share_id}' creator '{pre_live.get('creatorId')}' failed canonical admin check "
                f"(user_exists={pre_live.get('creatorUserId') is not None}, "
                f"type={pre_live.get('creatorIsAdminType')!r}, value={pre_live.get('creatorIsAdmin')!r})"
            )

        # 3. Consistent SQLite online backup (WAL-safe)
        backup_ts = time.strftime("%Y%m%d_%H%M%S")
        db_backup = f"{db_path}.bak.{backup_ts}"
        sqlite_online_backup(db_path, db_backup)
        print(f"  [OK] Online SQLite backup saved to {db_backup}")

        # 4. Copy candidate APK under a unique file ID (never overwriting old APK bytes),
        #    then fsync real_share_dir BEFORE writing journal, committing DB rows, or recording baseline (R3-B1).
        new_file_id = str(uuid.uuid4())
        tmp_target = os.path.join(real_share_dir, f".{new_file_id}.tmp")
        final_target = os.path.join(real_share_dir, new_file_id)

        try:
            with open(apk_path, "rb") as src_f, open(tmp_target, "wb") as dst_f:
                shutil.copyfileobj(src_f, dst_f, length=65536)
                dst_f.flush()
                os.fsync(dst_f.fileno())
            os.chmod(tmp_target, 0o644)
            os.replace(tmp_target, final_target)
            fsync_dir(real_share_dir)
        except Exception:
            try:
                if os.path.exists(tmp_target):
                    os.remove(tmp_target)
            except OSError:
                pass
            safe_remove_share_file(real_share_dir, new_file_id)
            raise

        live_sha = sha256_file(final_target)
        if live_sha != expected_sha256:
            safe_remove_share_file(real_share_dir, new_file_id)
            try:
                fsync_dir(real_share_dir)
            except OSError:
                pass
            raise RuntimeError("On-disk APK SHA-256 mismatch immediately after atomic move")

        # 5. Prepare durable transaction journal BEFORE mutating live Share/File rows
        now_ms = int(time.time() * 1000)
        app_name = resolve_app_name(cfg.get("appName") or os.environ.get("APP_NAME"))
        share_title = f"{app_name} 安卓 App v{ver_name}"
        share_desc = f"{app_name} 安卓客户端 v{ver_name} (versionCode={ver_code}, sha256={expected_sha256})"

        prev_share = {
            "name": pre_live["name"],
            "description": pre_live["description"],
            "createdAt": pre_live["createdAt"],
            "uploadLocked": pre_live["uploadLocked"],
            "isZipReady": pre_live["isZipReady"],
        }
        prev_share_full = pre_live["shareFull"]
        prev_files_full = pre_live["filesFull"]
        prev_files = extract_files_from_snapshot(prev_files_full, share_id)
        prev_cleanup_ids = extract_cleanup_file_ids(prev_files_full)

        expected_cand_share_full = dict(prev_share_full)
        expected_cand_share_full["name"] = encode_sql_val(share_title)
        expected_cand_share_full["description"] = encode_sql_val(share_desc)
        # Preserve Share.createdAt across in-place APK updates so generation-bound share_visibility stays valid!
        expected_cand_share_full["uploadLocked"] = encode_sql_val(1)
        expected_cand_share_full["isZipReady"] = encode_sql_val(0)

        journal = {
            "releaseId": str(uuid.uuid4()),
            "shareId": share_id,
            "phase": "prepared",
            "dbBackup": db_backup,
            "stateFile": state_file,
            "candidate": {
                "fileId": new_file_id,
                "fileName": apk_name,
                "apkSize": apk_size,
                "versionName": ver_name,
                "versionCode": ver_code,
                "sha256": expected_sha256,
                "shareTitle": share_title,
                "shareDesc": share_desc,
                "androidFingerprint": android_fingerprint,
                "androidTree": cfg.get("androidTree", ""),
                "releaseScriptsHash": cfg.get("releaseScriptsHash", ""),
                "gitSha": cfg.get("gitSha", ""),
            },
            "prevShare": prev_share,
            "prevFiles": prev_files,
            "prevShareFull": prev_share_full,
            "prevFilesFull": prev_files_full,
            "candidateShareFull": expected_cand_share_full,
            "candidateFilesFull": None,
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        try:
            atomic_write_json(journal_path, journal)
        except Exception:
            safe_remove_share_file(real_share_dir, new_file_id)
            try:
                fsync_dir(real_share_dir)
            except OSError:
                pass
            raise

        # 6. Commit new Share/File rows in ONE transaction (re-checking canonical admin & COMPLETE prior snapshot inside BEGIN IMMEDIATE).
        #    Keep superseded APK bytes untouched on disk until BOTH verification AND baseline persistence succeed!
        cand_share_full = None
        cand_files_full = None
        conn = sqlite3.connect(db_path, timeout=30)
        conn.isolation_level = None
        try:
            cur = conn.cursor()
            cur.execute("PRAGMA synchronous = FULL")
            cur.execute("BEGIN IMMEDIATE")
            row = cur.execute(
                """
                SELECT s.id, s.creatorId, u.id, u.isAdmin, typeof(u.isAdmin),
                       s.name, s.description, s.createdAt, s.uploadLocked, s.isZipReady
                FROM Share s
                LEFT JOIN User u ON u.id = s.creatorId
                WHERE s.id = ?
                """,
                (share_id,),
            ).fetchone()
            if not row:
                raise RuntimeError(f"Share '{share_id}' not found in Pingvin DB")
            if not is_canonical_admin(row[2], row[3], row[4]):
                raise RuntimeError(
                    f"Share '{share_id}' creator '{row[1]}' failed canonical admin check "
                    f"(user_exists={row[2] is not None}, type={row[4]!r}, value={row[3]!r})"
                )

            # Re-verify COMPLETE Share row (excluding volatile views) + ALL File rows did not change since the single eligibility read snapshot
            tx_share_full, tx_files_full = snapshot_share_and_files(cur, share_id)
            if not share_snapshots_match(tx_share_full, prev_share_full) or tx_files_full != prev_files_full:
                raise RuntimeError(
                    "Concurrent modification detected on Share or File rows before commit"
                )

            file_cols = [c[1] for c in cur.execute("PRAGMA table_info(File)").fetchall()]
            has_created_at = "createdAt" in file_cols

            cur.execute("DELETE FROM File WHERE shareId = ?", (share_id,))
            if has_created_at:
                cur.execute(
                    "INSERT INTO File (id, createdAt, name, size, shareId) VALUES (?, ?, ?, ?, ?)",
                    (new_file_id, now_ms, apk_name, str(apk_size), share_id),
                )
            else:
                cur.execute(
                    "INSERT INTO File (id, name, size, shareId) VALUES (?, ?, ?, ?)",
                    (new_file_id, apk_name, str(apk_size), share_id),
                )

            cur.execute(
                """
                UPDATE Share
                SET name = ?, description = ?, uploadLocked = 1, isZipReady = 0
                WHERE id = ?
                """,
                (share_title, share_desc, share_id),
            )
            # Capture and DURABLY PERSIST (with parent-dir fsync) the exact post-commit candidate Share + File state
            # across all columns WHILE BEGIN IMMEDIATE IS STILL OPEN (BEFORE COMMIT!).
            cand_share_full, cand_files_full = snapshot_share_and_files(cur, share_id)
            journal["phase"] = "committing"
            journal["candidateShareFull"] = cand_share_full
            journal["candidateFilesFull"] = cand_files_full
            atomic_write_json(journal_path, journal)
            cur.execute("COMMIT")
        except Exception:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
            safe_remove_share_file(real_share_dir, new_file_id)
            try:
                fsync_dir(real_share_dir)
            except OSError:
                pass
            try:
                if os.path.exists(journal_path):
                    os.remove(journal_path)
                    fsync_dir(journal_dir)
            except OSError:
                pass
            raise
        finally:
            conn.close()

        if inject_crash_right_after_sqlite_commit:
            sys.stdout.flush()
            sys.stderr.write(
                "INJECTED CRASH RIGHT AFTER SQLITE COMMIT (before post-commit journal phase update)\n"
            )
            sys.stderr.flush()
            os._exit(97)

        # Advance journal to committed (unverified) with exact post-commit full row snapshots
        journal["phase"] = "committed"
        atomic_write_json(journal_path, journal)

        if inject_crash_after_commit:
            sys.stdout.flush()
            sys.stderr.write("INJECTED CRASH AFTER COMMIT (simulating SIGKILL before verification)\n")
            sys.stderr.flush()
            os._exit(99)

        # 7. Run live post-commit verification AND durable baseline persistence BEFORE deleting old APK bytes!
        try:
            if inject_verify_failure:
                raise RuntimeError("Injected post-commit verification failure")

            if sha256_file(final_target) != expected_sha256:
                raise RuntimeError("Live file SHA-256 verification failed")

            if verify_mode == "relay":
                verify_live_via_relay(
                    db_path=db_path,
                    relay_url=cfg["relayUrl"],
                    expected_ver_name=ver_name,
                    expected_ver_code=ver_code,
                    expected_sha256=expected_sha256,
                    expected_share_id=share_id,
                    expected_file_id=new_file_id,
                    verifier_user_id=str(cfg.get("verifierUserId") or ""),
                    expected_relay_origin=str(cfg.get("expectedRelayOrigin") or ""),
                )
            elif verify_mode == "http":
                verify_live_via_http(
                    latest_url=cfg["verifyLatestUrl"],
                    download_base_url=cfg["verifyDownloadBaseUrl"],
                    cookie_header=cfg["verifyCookie"],
                    expected_ver_name=ver_name,
                    expected_ver_code=ver_code,
                    expected_sha256=expected_sha256,
                    expected_share_id=share_id,
                    expected_file_id=new_file_id,
                    require_production_relay=False,
                )

            # Re-verify complete live Share + File snapshot inside BEGIN IMMEDIATE BEFORE
            # recording verified_finalizing and persisting state_file (R3-B1).
            state_payload = build_state_payload_from_candidate(journal["candidate"], share_id) if state_file else None

            def _finalize_baseline(_cur):
                journal["phase"] = "verified_finalizing"
                if state_payload is not None:
                    journal["statePayload"] = state_payload
                atomic_write_json(journal_path, journal)

                # Persist durable baseline (with dir fsync) BEFORE removing superseded old APK bytes!
                if state_file:
                    if inject_baseline_write_failure:
                        raise OSError("Injected baseline persistence failure")
                    atomic_write_json(state_file, state_payload)
                    print(f"  [OK] Updated published release baseline at {state_file}")

                    if inject_crash_after_baseline_write:
                        sys.stdout.flush()
                        sys.stderr.write(
                            "INJECTED CRASH AFTER BASELINE WRITE (simulating SIGKILL at baseline-to-journal boundary)\n"
                        )
                        sys.stderr.flush()
                        os._exit(98)

            matched_for_baseline, _ = run_under_immediate_snapshot_guard(
                db_path=db_path,
                share_id=share_id,
                expected_share_full=cand_share_full,
                expected_files_full=cand_files_full,
                action_fn=_finalize_baseline,
            )
            if not matched_for_baseline:
                raise RuntimeError(
                    "Concurrent modification detected on Share or File rows before baseline persistence; "
                    "aborting without updating baseline or deleting superseded APK bytes"
                )
        except Exception as post_err:
            # Never roll back a verified release if its baseline is ALREADY written on disk!
            existing_state = None
            if state_file and os.path.exists(state_file):
                try:
                    existing_state = read_state_file(state_file)
                except Exception:
                    existing_state = None
            if baseline_matches_candidate(existing_state, journal["candidate"], share_id):
                print(
                    f"WARNING: Post-verification finalization interrupted after durable baseline write ({post_err}); "
                    f"preserving verified live release and journal at {journal_path} for clean recovery.",
                    file=sys.stderr,
                )
                raise RuntimeError(
                    f"Release finalization interrupted after baseline write (preserved for recovery): {post_err}"
                ) from post_err

            print(
                f"ERROR: Post-commit verification or baseline persistence failed ({post_err}); "
                "executing conditional rollback to previous release...",
                file=sys.stderr,
            )
            rollback_status = "unknown"
            rollback_err_msg = ""
            try:
                rolled = conditional_rollback_db(
                    db_path=db_path,
                    share_id=share_id,
                    candidate_file_id=new_file_id,
                    candidate_share_desc=share_desc,
                    prev_share=prev_share,
                    prev_files=prev_files,
                    candidate_share_full=cand_share_full,
                    candidate_files_full=cand_files_full,
                    prev_share_full=prev_share_full,
                    prev_files_full=prev_files_full,
                )
                if rolled:
                    cleanup_superseded_files_under_immediate_guard(
                        db_path=db_path,
                        share_id=share_id,
                        real_share_dir=real_share_dir,
                        keep_file_id="",
                        cleanup_file_ids=[new_file_id],
                        expected_share_full=prev_share_full,
                        expected_files_full=prev_files_full,
                    )
                    if os.path.exists(journal_path):
                        os.remove(journal_path)
                        try:
                            fsync_dir(journal_dir)
                        except OSError:
                            pass
                    rollback_status = "rolled_back"
                    print(
                        "  [ROLLBACK OK] Previous Share/File rows and previous APK bytes restored intact.",
                        file=sys.stderr,
                    )
                else:
                    rollback_status = "skipped_concurrent_edit"
                    print(
                        "WARNING: Conditional rollback aborted because live Share/File rows no longer matched this candidate; "
                        f"preserving current live rows, journal ({journal_path}), and candidate bytes.",
                        file=sys.stderr,
                    )
            except Exception as rb_err:
                rollback_status = "rollback_failed"
                rollback_err_msg = str(rb_err)
                print(
                    f"CRITICAL: Transactional rollback failed ({rb_err}). "
                    f"Journal kept at {journal_path}; online backup available at {db_backup}",
                    file=sys.stderr,
                )

            if rollback_status == "rolled_back":
                raise RuntimeError(f"Release aborted and rolled back: {post_err}") from post_err
            if rollback_status == "skipped_concurrent_edit":
                raise RuntimeError(
                    f"Release verification/finalization failed; conditional rollback skipped to preserve concurrent edit "
                    f"(journal preserved at {journal_path}): {post_err}"
                ) from post_err
            raise RuntimeError(
                f"Release verification/finalization failed AND rollback failed ({rollback_err_msg}); "
                f"journal preserved at {journal_path}: {post_err}"
            ) from post_err

        # 8. Both verification AND durable baseline recording succeeded -> mark journal, then re-verify
        #    complete live Share + File snapshot + File-table references inside BEGIN IMMEDIATE before unlinking old APK bytes (R3-B1).
        journal["phase"] = "verified_baseline_recorded"
        atomic_write_json(journal_path, journal)

        cleanup_status, skipped_refs = cleanup_superseded_files_under_immediate_guard(
            db_path=db_path,
            share_id=share_id,
            real_share_dir=real_share_dir,
            keep_file_id=new_file_id,
            cleanup_file_ids=prev_cleanup_ids,
            expected_share_full=cand_share_full,
            expected_files_full=cand_files_full,
        )
        if cleanup_status == "snapshot_mismatch":
            raise RuntimeError(
                "Concurrent modification detected on Share or File rows before superseded APK cleanup; "
                f"preserving old APK bytes and journal at {journal_path}"
            )
        if skipped_refs:
            print(
                f"  [WARN] Preserved live-referenced file ID(s) during superseded APK cleanup: {skipped_refs}",
                file=sys.stderr,
            )

        if os.path.exists(journal_path):
            os.remove(journal_path)
            fsync_dir(journal_dir)
        return "published"


def main() -> int:
    parser = argparse.ArgumentParser(description="Transactional Pingvin Android APK publisher")
    parser.add_argument("--config-b64", help="Base64-encoded JSON configuration")
    parser.add_argument("--config-file", help="Path to JSON configuration file")
    parser.add_argument(
        "--check-eligibility-only",
        action="store_true",
        help="Reconcile journal and check live publication eligibility under lock without publishing",
    )
    parser.add_argument(
        "--reconcile-only",
        action="store_true",
        help="Reconcile any interrupted release journal under lock and exit",
    )
    args = parser.parse_args()

    if args.config_b64:
        cfg = json.loads(base64.b64decode(args.config_b64).decode("utf-8"))
    elif args.config_file:
        with open(args.config_file, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    else:
        cfg = json.loads(sys.stdin.read())

    outcome = publish_release(
        cfg,
        check_eligibility_only=args.check_eligibility_only,
        reconcile_only=args.reconcile_only,
    )
    if args.check_eligibility_only:
        print(f"ELIGIBILITY_OUTCOME={outcome}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
