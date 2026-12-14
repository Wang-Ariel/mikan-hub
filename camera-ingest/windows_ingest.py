#!/usr/bin/env python3
r"""
Orange Hub Camera Ingest Daemon for Windows (Idle Home PC / Mini PC)

Works seamlessly with:
  1. Camera Utility Inbox (Wi-Fi): your camera utility auto-downloads into INBOX_DIR ->
     this daemon detects completed files, dedups via SHA-1, streams directly to Immich,
     and optionally cleans up the inbox file!
  2. Removable SD Card Auto-Ingest: Plug your SD card into the PC -> automatically detects
     any removable drive containing DCIM\, uploads all new JPG/CR2/MOV to Immich (read-only,
     never modifies your SD card!).

Zero third-party Python dependencies (Python 3.9+ stdlib only).
"""

import argparse
import ctypes
import logging
import os
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from immich_ingest import (
    ImmichClient,
    StateDB,
    env_bool,
    hash_file_sha1,
    ingest_directory,
    is_supported_media,
)

DRIVE_REMOVABLE = 2

log = logging.getLogger("windows-camera-ingest")


def load_env_file(env_path: Path) -> None:
    if not env_path.is_file():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


def acquire_windows_mutex(name: str = "Global\\OrangeHubCameraIngestMutex"):
    if sys.platform != "win32":
        return True
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.CreateMutexW(None, False, name)
    ERROR_ALREADY_EXISTS = 183
    if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
        return None
    return handle


def list_removable_drives() -> list[tuple[str, str]]:
    """Returns list of (drive_root e.g. 'E:\\', volume_key) for currently mounted removable drives."""
    if sys.platform != "win32":
        return []
    kernel32 = ctypes.windll.kernel32
    mask = kernel32.GetLogicalDrives()
    drives = []
    for i in range(26):
        if not (mask & (1 << i)):
            continue
        root = f"{chr(65 + i)}:\\"
        if kernel32.GetDriveTypeW(root) != DRIVE_REMOVABLE:
            continue
        vol_name = ctypes.create_unicode_buffer(261)
        serial = ctypes.c_uint32(0)
        ok = kernel32.GetVolumeInformationW(
            root, vol_name, 261, ctypes.byref(serial), None, None, None, 0
        )
        if not ok:
            continue
        vol_key = f"{root}:{serial.value:08x}"
        drives.append((root, vol_key))
    return drives


def scan_inbox_once(
    inbox_dir: Path,
    client: ImmichClient,
    db: StateDB,
    album_id: str,
    delete_after: bool,
    stable_tracker: dict,
) -> int:
    """
    Uploads files dropped by Canon EOS Utility into inbox_dir once their size & mtime
    remain unchanged for >= 3 seconds (so half-written RAW/MOV files are never touched).
    """
    if not inbox_dir.is_dir():
        return 0

    now = time.monotonic()
    current_paths = set()
    ready_files = []

    for dirpath, dirnames, filenames in os.walk(inbox_dir):
        dirnames[:] = [d for d in dirnames if not d.startswith(".")]
        for fn in sorted(filenames):
            p = Path(dirpath) / fn
            if not is_supported_media(p):
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            key = str(p)
            current_paths.add(key)
            sig = (st.st_size, int(st.st_mtime_ns))
            prev = stable_tracker.get(key)
            if prev is None or prev[0] != sig:
                stable_tracker[key] = (sig, now)
            elif now - prev[1] >= 3.0 and st.st_size > 0:
                ready_files.append(p)

    for stale in list(stable_tracker.keys()):
        if stale not in current_paths:
            del stable_tracker[stale]

    if not ready_files:
        return 0

    uploaded = 0
    created_ids = []
    for p in ready_files:
        try:
            sha_hex, sha_b64 = hash_file_sha1(p)
            if db.has_sha1(sha_b64):
                log.info("Inbox skip (local ledger duplicate): %s", p.name)
                if delete_after:
                    p.unlink(missing_ok=True)
                stable_tracker.pop(str(p), None)
                continue

            chk = client.bulk_check([("0", sha_b64)])
            if chk.get("0") == "reject":
                db.mark_sha1(sha_b64, p.name, p.stat().st_size, "")
                log.info("Inbox skip (already on Immich): %s", p.name)
                if delete_after:
                    p.unlink(missing_ok=True)
                stable_tracker.pop(str(p), None)
                continue

            asset_id, status = client.stream_upload_file(p, sha_hex)
            db.mark_sha1(sha_b64, p.name, p.stat().st_size, asset_id)
            if status != "duplicate":
                uploaded += 1
                if asset_id:
                    created_ids.append(asset_id)
                log.info("Inbox uploaded %s -> %s", p.name, asset_id)
            else:
                log.info("Inbox duplicate on server: %s", p.name)

            if delete_after:
                p.unlink(missing_ok=True)
                # Remove empty date subfolders created by EOS Utility (never remove inbox_dir itself)
                parent = p.parent
                while parent != inbox_dir and parent.is_dir():
                    try:
                        parent.rmdir()
                    except OSError:
                        break
                    parent = parent.parent
            stable_tracker.pop(str(p), None)
        except Exception as e:
            log.error("Inbox upload failed for %s: %s", p, e)

    if album_id and created_ids:
        try:
            client.add_assets_to_album(album_id, created_ids)
            log.info("Added %d inbox photo(s) to album", len(created_ids))
        except Exception as e:
            log.warning("Add to album failed: %s", e)

    return uploaded


def main() -> int:
    base_local = Path(os.environ.get("LOCALAPPDATA", "."))
    legacy_env = base_local / "FamilyHubCameraIngest" / "config.env"
    default_env = base_local / "OrangeHubCameraIngest" / "config.env"
    if legacy_env.is_file() and not default_env.is_file():
        default_env = legacy_env
    parser = argparse.ArgumentParser(description="Orange Hub Windows Camera Ingest Watcher")
    parser.add_argument("--env", default=str(default_env), help="Path to config.env")
    parser.add_argument("--self-test", action="store_true", help="Verify Immich connection and exit")
    parser.add_argument("--once", action="store_true", help="Scan inbox & removable drives once and exit")
    args = parser.parse_args()

    load_env_file(Path(args.env))

    log_dir = Path(os.environ.get("INGEST_LOG_DIR", str(default_env.parent)))
    log_dir.mkdir(parents=True, exist_ok=True)
    fh = logging.FileHandler(log_dir / "camera-ingest.log", encoding="utf-8")
    fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s", "%Y-%m-%d %H:%M:%S"))
    logging.getLogger().addHandler(fh)

    immich_url = os.environ.get("IMMICH_URL", "").strip()
    immich_key = os.environ.get("IMMICH_API_KEY", "").strip()
    if not immich_url or not immich_key or "REPLACE_WITH" in immich_key:
        log.error("Please configure IMMICH_URL and IMMICH_API_KEY in %s", args.env)
        return 2

    client = ImmichClient(immich_url, immich_key, device_id=os.environ.get("INGEST_DEVICE_ID", "camera-ingest-windows"))

    if args.self_test:
        me = client.verify_auth()
        log.info("Immich auth OK! Connected as %s (%s)", me.get("name"), me.get("email"))
        alb = os.environ.get("DEFAULT_ALBUM_NAME", "").strip()
        if alb:
            aid = client.get_or_create_album(alb)
            log.info("Target album ready: '%s' (%s)", alb, aid)
        return 0

    mutex = acquire_windows_mutex()
    if mutex is None:
        log.info("Another instance is already running; exiting.")
        return 0

    db_path = Path(os.environ.get("INGEST_STATE_DB", str(default_env.parent / "state.db")))
    db = StateDB(str(db_path))

    inbox_dir = Path(os.environ.get("INBOX_DIR", "C:\\CameraIngest\\Inbox"))
    inbox_dir.mkdir(parents=True, exist_ok=True)
    delete_inbox = env_bool("DELETE_INBOX_AFTER_UPLOAD", True)
    watch_sd = env_bool("WATCH_REMOVABLE_SD", True)
    alb_name = os.environ.get("DEFAULT_ALBUM_NAME", "").strip()

    album_id = ""
    if alb_name:
        try:
            album_id = client.get_or_create_album(alb_name)
        except Exception as e:
            log.warning("Could not resolve album '%s': %s", alb_name, e)

    log.info(
        "Windows Camera Ingest started | inbox=%s (delete_after=%s) | watch_sd=%s | album=%s",
        inbox_dir, delete_inbox, watch_sd, alb_name or "(none)",
    )

    seen_volumes = set()
    stable_tracker = {}

    while True:
        try:
            scan_inbox_once(inbox_dir, client, db, album_id, delete_inbox, stable_tracker)

            if watch_sd:
                current_drives = list_removable_drives()
                current_keys = {vk for _, vk in current_drives}
                seen_volumes.intersection_update(current_keys)

                for root, vk in current_drives:
                    if vk in seen_volumes:
                        continue
                    dcim = Path(root) / "DCIM"
                    if not dcim.is_dir() and not env_bool("SCAN_ALL_DIRS", False):
                        seen_volumes.add(vk)
                        continue
                    log.info("Detected camera SD card %s (%s) — starting read-only ingest...", root, vk)
                    up, skip, fail = ingest_directory(Path(root), client, db, album_id)
                    log.info("SD card %s finished: uploaded=%d skipped=%d failed=%d", root, up, skip, fail)
                    if fail == 0:
                        seen_volumes.add(vk)
        except Exception as e:
            log.error("Watcher loop error: %s", e)

        if args.once:
            break
        time.sleep(5)

    return 0


if __name__ == "__main__":
    sys.exit(main())
