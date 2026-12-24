#!/usr/bin/env python3
"""
Mikan Hub Camera Ingest Daemon (Raspberry Pi / Mini Linux Host)
Supports:
  1. SD Card auto-ingest (triggered by udev -> systemd on USB card reader plug-in)
  2. Camera Wi-Fi PTP/IP auto-pull (via gphoto2, streaming one file at a time with zero local bloat)

Zero third-party Python dependencies (Python 3.9+ stdlib only).
"""

import argparse
import base64
import datetime
try:
    import fcntl
except ImportError:
    fcntl = None
import hashlib
import http.client
import json
import logging
import mimetypes
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.parse
import uuid
from pathlib import Path

MEDIA_EXTS = {
    ".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp",
    ".cr2", ".cr3", ".dng", ".raw", ".arw", ".nef", ".raf", ".orf",
    ".mov", ".mp4", ".m4v", ".avi", ".mts",
}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
log = logging.getLogger("camera-ingest")


def env_bool(name: str, default: bool = False) -> bool:
    v = os.environ.get(name)
    if v is None:
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


def set_pi_led(mode: str) -> None:
    """Optional Raspberry Pi ACT LED status indicator (safe no-op on non-Pi Linux)."""
    if not env_bool("BLINK_PI_LED", True):
        return
    led_dir = None
    for candidate in ("/sys/class/leds/ACT", "/sys/class/leds/led0"):
        if os.path.isdir(candidate):
            led_dir = candidate
            break
    if not led_dir:
        return
    try:
        trig = os.path.join(led_dir, "trigger")
        bright = os.path.join(led_dir, "brightness")
        if mode == "busy":
            Path(trig).write_text("timer\n")
            for f, val in (("delay_on", "120"), ("delay_off", "120")):
                p = os.path.join(led_dir, f)
                if os.path.exists(p):
                    Path(p).write_text(val + "\n")
        elif mode == "done":
            Path(trig).write_text("none\n")
            for _ in range(3):
                Path(bright).write_text("1\n")
                time.sleep(0.35)
                Path(bright).write_text("0\n")
                time.sleep(0.25)
            Path(trig).write_text("mmc0\n")
        elif mode == "error":
            Path(trig).write_text("heartbeat\n")
        else:
            Path(trig).write_text("mmc0\n")
    except Exception:
        pass


class StateDB:
    def __init__(self, db_path: str):
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self.conn = sqlite3.connect(db_path, timeout=30)
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute(
            """
            CREATE TABLE IF NOT EXISTS uploaded_sha1 (
                sha1_b64 TEXT PRIMARY KEY,
                file_name TEXT NOT NULL,
                file_size INTEGER NOT NULL,
                asset_id TEXT,
                uploaded_at TEXT NOT NULL
            )
            """
        )
        self.conn.execute(
            """
            CREATE TABLE IF NOT EXISTS camera_seen (
                camera_id TEXT NOT NULL,
                remote_path TEXT NOT NULL,
                seen_at TEXT NOT NULL,
                PRIMARY KEY (camera_id, remote_path)
            )
            """
        )
        self.conn.commit()

    def has_sha1(self, sha1_b64: str) -> bool:
        row = self.conn.execute("SELECT 1 FROM uploaded_sha1 WHERE sha1_b64 = ?", (sha1_b64,)).fetchone()
        return row is not None

    def mark_sha1(self, sha1_b64: str, file_name: str, file_size: int, asset_id: str = "") -> None:
        now = datetime.datetime.now(datetime.timezone.utc).isoformat()
        self.conn.execute(
            "INSERT OR REPLACE INTO uploaded_sha1 (sha1_b64, file_name, file_size, asset_id, uploaded_at) VALUES (?, ?, ?, ?, ?)",
            (sha1_b64, file_name, file_size, asset_id or "", now),
        )
        self.conn.commit()

    def has_camera_file(self, camera_id: str, remote_path: str) -> bool:
        row = self.conn.execute(
            "SELECT 1 FROM camera_seen WHERE camera_id = ? AND remote_path = ?",
            (camera_id, remote_path),
        ).fetchone()
        return row is not None

    def mark_camera_file(self, camera_id: str, remote_path: str) -> None:
        now = datetime.datetime.now(datetime.timezone.utc).isoformat()
        self.conn.execute(
            "INSERT OR REPLACE INTO camera_seen (camera_id, remote_path, seen_at) VALUES (?, ?, ?)",
            (camera_id, remote_path, now),
        )
        self.conn.commit()


class ImmichClient:
    def __init__(self, base_url: str, api_key: str, device_id: str = "orangehub-camera-ingest"):
        self.base_url = base_url.rstrip("/")
        self.parsed = urllib.parse.urlparse(self.base_url)
        if self.parsed.scheme not in ("http", "https") or not self.parsed.hostname:
            raise ValueError(f"Invalid IMMICH_URL: {base_url}")
        self.api_key = api_key.strip()
        self.device_id = device_id

    def _connect(self, timeout: int = 60) -> http.client.HTTPConnection:
        port = self.parsed.port or (443 if self.parsed.scheme == "https" else 80)
        if self.parsed.scheme == "https":
            return http.client.HTTPSConnection(self.parsed.hostname, port, timeout=timeout)
        return http.client.HTTPConnection(self.parsed.hostname, port, timeout=timeout)

    def _path(self, suffix: str) -> str:
        prefix = self.parsed.path.rstrip("/")
        return f"{prefix}{suffix}"

    def request_json(self, method: str, suffix: str, payload=None, timeout: int = 30):
        conn = self._connect(timeout=timeout)
        try:
            headers = {
                "x-api-key": self.api_key,
                "Accept": "application/json",
            }
            body = None
            if payload is not None:
                body = json.dumps(payload).encode("utf-8")
                headers["Content-Type"] = "application/json"
            conn.request(method, self._path(suffix), body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status >= 400:
                raise RuntimeError(f"Immich {method} {suffix} -> HTTP {resp.status}: {raw.decode('utf-8', 'replace')[:300]}")
            if not raw:
                return {}
            return json.loads(raw.decode("utf-8"))
        finally:
            conn.close()

    def verify_auth(self) -> dict:
        return self.request_json("GET", "/api/users/me")

    def bulk_check(self, items: list) -> dict:
        """items: list of (client_id, sha1_b64). Returns dict client_id -> action ('accept'|'reject')."""
        if not items:
            return {}
        out = {}
        for i in range(0, len(items), 100):
            chunk = items[i : i + 100]
            payload = {"assets": [{"id": cid, "checksum": sha1} for cid, sha1 in chunk]}
            res = self.request_json("POST", "/api/assets/bulk-upload-check", payload, timeout=30)
            for r in res.get("results", []):
                out[r.get("id")] = r.get("action")
        return out

    def get_or_create_album(self, album_name: str) -> str:
        name = album_name.strip()
        if not name:
            return ""
        albums = self.request_json("GET", "/api/albums")
        for a in albums if isinstance(albums, list) else []:
            if (a.get("albumName") or "").strip() == name:
                return a.get("id") or ""
        created = self.request_json("POST", "/api/albums", {"albumName": name})
        return created.get("id") or ""

    def add_assets_to_album(self, album_id: str, asset_ids: list) -> None:
        if not album_id or not asset_ids:
            return
        for i in range(0, len(asset_ids), 200):
            chunk = asset_ids[i : i + 200]
            self.request_json("PUT", f"/api/albums/{album_id}/assets", {"ids": chunk}, timeout=30)

    def stream_upload_file(self, file_path: Path, sha1_hex: str) -> tuple[str, str]:
        """
        Streams file_path directly from disk to Immich POST /api/assets without loading whole file into RAM.
        Returns (asset_id, status: 'created'|'duplicate').
        """
        st = file_path.stat()
        mtime_iso = datetime.datetime.fromtimestamp(st.st_mtime, tz=datetime.timezone.utc).isoformat()
        device_asset_id = f"{self.device_id}-{file_path.name}-{st.st_size}-{int(st.st_mtime)}"
        mime = mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
        boundary = f"----OrangeHubIngest{uuid.uuid4().hex}"

        fields = [
            ("deviceAssetId", device_asset_id),
            ("deviceId", self.device_id),
            ("fileCreatedAt", mtime_iso),
            ("fileModifiedAt", mtime_iso),
            ("isFavorite", "false"),
        ]
        head_parts = []
        for k, v in fields:
            head_parts.append(
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{k}"\r\n\r\n'
                f"{v}\r\n"
            )
        safe_name = file_path.name.replace('"', "_")
        head_parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="assetData"; filename="{safe_name}"\r\n'
            f"Content-Type: {mime}\r\n\r\n"
        )
        head_bytes = "".join(head_parts).encode("utf-8")
        tail_bytes = f"\r\n--{boundary}--\r\n".encode("utf-8")
        total_len = len(head_bytes) + st.st_size + len(tail_bytes)

        conn = self._connect(timeout=300)
        try:
            conn.putrequest("POST", self._path("/api/assets"))
            conn.putheader("x-api-key", self.api_key)
            conn.putheader("x-immich-checksum", sha1_hex)
            conn.putheader("Accept", "application/json")
            conn.putheader("Content-Type", f"multipart/form-data; boundary={boundary}")
            conn.putheader("Content-Length", str(total_len))
            conn.endheaders()

            conn.send(head_bytes)
            with open(file_path, "rb") as f:
                while True:
                    buf = f.read(256 * 1024)
                    if not buf:
                        break
                    conn.send(buf)
            conn.send(tail_bytes)

            resp = conn.getresponse()
            raw = resp.read()
            if resp.status not in (200, 201):
                raise RuntimeError(f"Upload {file_path.name} -> HTTP {resp.status}: {raw.decode('utf-8', 'replace')[:300]}")
            data = json.loads(raw.decode("utf-8")) if raw else {}
            status = data.get("status") or ("duplicate" if resp.status == 200 else "created")
            return (data.get("id") or "", status)
        finally:
            conn.close()


def hash_file_sha1(path: Path) -> tuple[str, str]:
    """Returns (sha1_hex, sha1_base64) using streaming 256KB reads."""
    h = hashlib.sha1()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(256 * 1024)
            if not chunk:
                break
            h.update(chunk)
    digest = h.digest()
    return h.hexdigest(), base64.b64encode(digest).decode("ascii")


def is_supported_media(path: Path) -> bool:
    if path.name.startswith(".") or path.name.startswith("._"):
        return False
    return path.suffix.lower() in MEDIA_EXTS


def ingest_directory(root_dir: Path, client: ImmichClient, db: StateDB, album_id: str) -> tuple[int, int, int]:
    """Scans root_dir (preferring DCIM/ unless SCAN_ALL_DIRS=true) and uploads all new media."""
    scan_root = root_dir
    dcim = root_dir / "DCIM"
    if not env_bool("SCAN_ALL_DIRS", False) and dcim.is_dir():
        scan_root = dcim

    files = []
    for dirpath, dirnames, filenames in os.walk(scan_root):
        dirnames[:] = [d for d in dirnames if not d.startswith(".") and d.upper() not in ("SYSTEM VOLUME INFORMATION", "$RECYCLE.BIN", "MISC")]
        for fn in sorted(filenames):
            p = Path(dirpath) / fn
            if is_supported_media(p):
                files.append(p)

    log.info("Scanned %s -> %d media file(s)", scan_root, len(files))
    if not files:
        return (0, 0, 0)

    uploaded = 0
    skipped = 0
    failed = 0
    created_ids = []

    # Process in streaming batches of 40 so memory stays flat and progress is continuous
    for i in range(0, len(files), 40):
        batch = files[i : i + 40]
        candidates = []
        for p in batch:
            try:
                sha_hex, sha_b64 = hash_file_sha1(p)
                if db.has_sha1(sha_b64):
                    skipped += 1
                    continue
                candidates.append((p, sha_hex, sha_b64))
            except Exception as e:
                log.warning("Hash failed for %s: %s", p, e)
                failed += 1

        if not candidates:
            continue

        check_map = {}
        try:
            check_map = client.bulk_check([(str(idx), c[2]) for idx, c in enumerate(candidates)])
        except Exception as e:
            log.warning("bulk-upload-check failed (will upload directly): %s", e)

        for idx, (p, sha_hex, sha_b64) in enumerate(candidates):
            action = check_map.get(str(idx), "accept")
            if action == "reject":
                db.mark_sha1(sha_b64, p.name, p.stat().st_size, "")
                skipped += 1
                continue
            try:
                asset_id, status = client.stream_upload_file(p, sha_hex)
                db.mark_sha1(sha_b64, p.name, p.stat().st_size, asset_id)
                if status == "duplicate":
                    skipped += 1
                else:
                    uploaded += 1
                    if asset_id:
                        created_ids.append(asset_id)
                    log.info("Uploaded [%d/%d] %s -> %s", uploaded, len(files), p.name, asset_id)
            except Exception as e:
                log.error("Upload failed for %s: %s", p.name, e)
                failed += 1

    if album_id and created_ids:
        try:
            client.add_assets_to_album(album_id, created_ids)
            log.info("Added %d new asset(s) to album %s", len(created_ids), album_id)
        except Exception as e:
            log.warning("Add to album failed: %s", e)

    return (uploaded, skipped, failed)


def run_sdcard_mode(device: str, client: ImmichClient, db: StateDB, album_id: str) -> int:
    if not device.startswith("/dev/"):
        device = f"/dev/{device}"
    if not os.path.exists(device):
        log.warning("Device %s disappeared before mount", device)
        return 0
    dev_name = os.path.basename(device)
    mount_point = Path(f"/run/camera-ingest/{dev_name}")
    mount_point.mkdir(parents=True, exist_ok=True)

    set_pi_led("busy")
    mounted = False
    try:
        res = subprocess.run(
            ["mount", "-o", "ro,noatime", device, str(mount_point)],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            log.warning("Could not mount %s (may be swap/non-photo partition): %s", device, res.stderr.strip())
            set_pi_led("idle")
            return 0
        mounted = True
        log.info("Mounted %s read-only at %s", device, mount_point)
        up, skip, fail = ingest_directory(mount_point, client, db, album_id)
        log.info("SD card %s complete: uploaded=%d skipped=%d failed=%d", dev_name, up, skip, fail)
        set_pi_led("error" if fail > 0 else "done")
        return 1 if fail > 0 else 0
    finally:
        if mounted:
            subprocess.run(["umount", str(mount_point)], check=False)
            log.info("Unmounted %s safely — ready to eject", device)
        try:
            mount_point.rmdir()
        except OSError:
            pass


def tcp_port_open(host: str, port: int, timeout: float = 1.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def list_ptpip_files(camera_ip: str) -> list[tuple[int, str, str]]:
    """
    Uses gphoto2 over Canon PTP/IP (port 15740) to list files on the camera.
    Returns list of (file_number, folder, filename).
    """
    proc = subprocess.run(
        ["gphoto2", "--port", f"ptpip:{camera_ip}", "--list-files"],
        capture_output=True,
        text=True,
        timeout=45,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or proc.stdout.strip() or f"gphoto2 exit {proc.returncode}")
    entries = []
    cur_folder = "/"
    for line in proc.stdout.splitlines():
        m_dir = re.search(r"in folder '([^']+)'", line)
        if m_dir:
            cur_folder = m_dir.group(1)
            continue
        m_file = re.match(r"^#(\d+)\s+(\S+)", line.strip())
        if m_file:
            num = int(m_file.group(1))
            fname = m_file.group(2)
            if is_supported_media(Path(fname)):
                entries.append((num, cur_folder, fname))
    return entries


def run_ptpip_mode(camera_ip: str, client: ImmichClient, db: StateDB, album_id: str) -> int:
    if not camera_ip:
        log.error("CAMERA_IP (or legacy CANON_6D_IP) is not set")
        return 1
    if not tcp_port_open(camera_ip, 15740, timeout=1.5):
        # Camera is powered off or Wi-Fi not active — quiet fast exit
        return 0
    if not shutil.which("gphoto2"):
        log.error("gphoto2 not installed; run sudo apt install -y gphoto2")
        return 1

    log.info("Camera detected at %s:15740 — listing files via PTP/IP...", camera_ip)
    set_pi_led("busy")
    cam_id = f"ptpip:{camera_ip}"
    try:
        entries = list_ptpip_files(camera_ip)
    except Exception as e:
        log.warning("PTP/IP list failed (camera may be busy or pairing pending): %s", e)
        set_pi_led("idle")
        return 0

    pending = [(num, folder, fn) for (num, folder, fn) in entries if not db.has_camera_file(cam_id, f"{folder.rstrip('/')}/{fn}")]
    log.info("Camera has %d total media file(s), %d new to pull", len(entries), len(pending))
    if not pending:
        set_pi_led("idle")
        return 0

    uploaded = 0
    skipped = 0
    failed = 0
    created_ids = []

    with tempfile.TemporaryDirectory(prefix="camera-ingest-") as tmpdir:
        for num, folder, fn in pending:
            remote_key = f"{folder.rstrip('/')}/{fn}"
            local_path = Path(tmpdir) / fn
            try:
                if local_path.exists():
                    local_path.unlink()
                dl = subprocess.run(
                    [
                        "gphoto2",
                        "--port", f"ptpip:{camera_ip}",
                        "--folder", folder,
                        "--get-file", str(num),
                        "--filename", str(local_path),
                        "--force-overwrite",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=180,
                )
                if dl.returncode != 0 or not local_path.exists():
                    raise RuntimeError(dl.stderr.strip() or f"gphoto2 get-file failed ({dl.returncode})")

                sha_hex, sha_b64 = hash_file_sha1(local_path)
                if db.has_sha1(sha_b64):
                    db.mark_camera_file(cam_id, remote_key)
                    skipped += 1
                    continue

                chk = client.bulk_check([("0", sha_b64)])
                if chk.get("0") == "reject":
                    db.mark_sha1(sha_b64, fn, local_path.stat().st_size, "")
                    db.mark_camera_file(cam_id, remote_key)
                    skipped += 1
                    continue

                asset_id, status = client.stream_upload_file(local_path, sha_hex)
                db.mark_sha1(sha_b64, fn, local_path.stat().st_size, asset_id)
                db.mark_camera_file(cam_id, remote_key)
                if status == "duplicate":
                    skipped += 1
                else:
                    uploaded += 1
                    if asset_id:
                        created_ids.append(asset_id)
                    log.info("Wi-Fi synced %s -> %s", fn, asset_id)
            except Exception as e:
                log.error("Wi-Fi sync failed for %s: %s", remote_key, e)
                failed += 1
            finally:
                try:
                    if local_path.exists():
                        local_path.unlink()
                except OSError:
                    pass

    if album_id and created_ids:
        try:
            client.add_assets_to_album(album_id, created_ids)
        except Exception as e:
            log.warning("Add to album failed: %s", e)

    log.info("Camera Wi-Fi sync complete: uploaded=%d skipped=%d failed=%d", uploaded, skipped, failed)
    set_pi_led("error" if failed > 0 else "done")
    return 1 if failed > 0 else 0


def _resolve_default_state_db() -> str:
    explicit = os.environ.get("INGEST_STATE_DB", "").strip()
    if explicit:
        return explicit
    # Preserve backward compatibility with legacy installations so already-uploaded files are never duplicated.
    legacy_db = "/var/lib/familyhub-camera-ingest/state.db"
    new_db = "/var/lib/orangehub-camera-ingest/state.db"
    if os.path.isfile(legacy_db) and not os.path.isfile(new_db):
        return legacy_db
    return new_db


def _load_optional_linux_env() -> None:
    for candidate in ("/etc/mikanhub-camera-ingest.env", "/etc/orangehub-camera-ingest.env", "/etc/familyhub-camera-ingest.env"):
        if os.path.isfile(candidate):
            try:
                for raw in open(candidate, "r", encoding="utf-8"):
                    line = raw.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip('"').strip("'")
                    if k and k not in os.environ:
                        os.environ[k] = v
                break
            except OSError:
                pass


def main() -> int:
    _load_optional_linux_env()
    parser = argparse.ArgumentParser(description="Mikan Hub Camera Ingest Daemon")
    parser.add_argument("--mode", choices=["sdcard", "ptpip", "dir", "self-test"], required=True)
    parser.add_argument("--device", default="", help="Block device path for sdcard mode (e.g. /dev/sda1)")
    parser.add_argument("--dir", default="", help="Local directory for dir mode")
    parser.add_argument(
        "--camera-ip",
        default=os.environ.get("CAMERA_IP") or os.environ.get("CANON_6D_IP", ""),
        help="Camera IP for ptpip mode (env: CAMERA_IP or legacy CANON_6D_IP)",
    )
    args = parser.parse_args()

    immich_url = os.environ.get("IMMICH_URL", "").strip()
    immich_key = os.environ.get("IMMICH_API_KEY", "").strip()
    if not immich_url or not immich_key:
        log.error("IMMICH_URL and IMMICH_API_KEY must be configured in environment or /etc/mikanhub-camera-ingest.env (legacy /etc/orangehub-camera-ingest.env is still read)")
        return 2

    client = ImmichClient(immich_url, immich_key, device_id=os.environ.get("INGEST_DEVICE_ID", "camera-ingest-linux"))

    if args.mode == "self-test":
        me = client.verify_auth()
        log.info("Immich auth OK! Connected as %s (%s)", me.get("name"), me.get("email"))
        alb_name = os.environ.get("DEFAULT_ALBUM_NAME", "").strip()
        if alb_name:
            aid = client.get_or_create_album(alb_name)
            log.info("Target album ready: '%s' (%s)", alb_name, aid)
        return 0

    lock_path = os.environ.get("INGEST_LOCK_PATH", "/run/camera-ingest.lock")
    lock_file = None
    if fcntl is not None:
        os.makedirs(os.path.dirname(lock_path), exist_ok=True)
        lock_file = open(lock_path, "w")
        try:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log.info("Another ingest job is already running; skipping overlapping trigger")
            return 0

    try:
        db = StateDB(_resolve_default_state_db())
        album_id = ""
        alb_name = os.environ.get("DEFAULT_ALBUM_NAME", "").strip()
        if alb_name:
            try:
                album_id = client.get_or_create_album(alb_name)
            except Exception as e:
                log.warning("Could not resolve album '%s' (uploading without album): %s", alb_name, e)

        if args.mode == "sdcard":
            return run_sdcard_mode(args.device, client, db, album_id)
        if args.mode == "ptpip":
            return run_ptpip_mode(args.camera_ip.strip(), client, db, album_id)
        if args.mode == "dir":
            up, skip, fail = ingest_directory(Path(args.dir), client, db, album_id)
            log.info("Directory sync complete: uploaded=%d skipped=%d failed=%d", up, skip, fail)
            return 1 if fail > 0 else 0
        return 0
    finally:
        if fcntl is not None and lock_file is not None:
            try:
                fcntl.flock(lock_file, fcntl.LOCK_UN)
                lock_file.close()
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
