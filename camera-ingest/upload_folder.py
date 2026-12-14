#!/usr/bin/env python3
r"""
Recursive Folder Uploader for Orange Hub Immich Cloud Photos.

Features:
  - Recursively scans ALL subfolders for photos, RAW (CR2/CR3/DNG/ARW/NEF/RAF), and videos (MOV/MP4)
  - Resume-safe: local SQLite ledger + Immich SHA-1 bulk-upload-check skips already-uploaded files
  - Streaming 256KB uploads (low RAM even for large 4K videos) with automatic retry (3x)
  - Optional --album "My Trip" to add all files into one album
  - Optional --album-by-folder to auto-create an album per top-level subfolder!
  - Optional --dry-run to preview counts & albums without uploading anything

Zero third-party dependencies (Python 3.9+ stdlib only).

Examples:
  python upload_folder.py "D:\Photos\2025_Japan" --album "2025 日本"
  python upload_folder.py "D:\Photos" --album-by-folder
  python upload_folder.py "D:\Photos" --dry-run
"""

import argparse
import getpass
import os
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from immich_ingest import ImmichClient, StateDB, hash_file_sha1, is_supported_media

SKIP_DIR_NAMES = {"SYSTEM VOLUME INFORMATION", "$RECYCLE.BIN", "@EADIR", "__MACOSX", "THUMBS"}


def load_env_file(env_path: Path) -> None:
    if not env_path.is_file():
        return
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


def collect_media_recursive(root: Path) -> list[Path]:
    found = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            d for d in dirnames if not d.startswith(".") and d.upper() not in SKIP_DIR_NAMES
        )
        for fn in sorted(filenames):
            p = Path(dirpath) / fn
            if is_supported_media(p):
                found.append(p)
    return found


def resolve_album_name(file_path: Path, root: Path, fixed_album: str, by_folder: bool) -> str:
    if fixed_album:
        return fixed_album
    if by_folder:
        try:
            rel = file_path.relative_to(root)
            if len(rel.parts) >= 2:
                return rel.parts[0]
            return root.name
        except ValueError:
            return root.name
    return ""


def upload_with_retry(client: ImmichClient, path: Path, sha_hex: str, retries: int = 3) -> tuple[str, str]:
    last_err = None
    for attempt in range(1, retries + 1):
        try:
            return client.stream_upload_file(path, sha_hex)
        except Exception as e:
            last_err = e
            if attempt < retries:
                wait_s = attempt * 2
                print(f"  [retry {attempt}/{retries}] {path.name}: {e} (waiting {wait_s}s...)", flush=True)
                time.sleep(wait_s)
    raise last_err


def main() -> int:
    base_local = Path(os.environ.get("LOCALAPPDATA", str(Path.home())))
    legacy_dir = base_local / "FamilyHubCameraIngest"
    default_dir = base_local / "OrangeHubCameraIngest"
    if (legacy_dir / "config.env").is_file() and not (default_dir / "config.env").is_file():
        default_dir = legacy_dir
    default_env = default_dir / "config.env"

    parser = argparse.ArgumentParser(
        description="Recursively upload all photos/RAW/videos in a folder (and all subfolders) to Immich."
    )
    parser.add_argument("folder", help="Root folder path to scan recursively")
    parser.add_argument("--url", default="", help="Immich URL (or set IMMICH_URL / config.env)")
    parser.add_argument("--api-key", default="", help="Immich API key (or set IMMICH_API_KEY / config.env)")
    parser.add_argument("--env", default=str(default_env), help="Optional config.env path")
    parser.add_argument("--album", default="", help="Add all uploaded photos into this single album")
    parser.add_argument(
        "--album-by-folder",
        action="store_true",
        help="Auto-create one album per top-level subfolder under the root folder",
    )
    parser.add_argument("--dry-run", action="store_true", help="Only scan and print summary without uploading")
    parser.add_argument("--no-local-cache", action="store_true", help="Ignore local SQLite cache (still dedups via Immich)")
    args = parser.parse_args()

    load_env_file(Path(args.env))

    root = Path(args.folder).expanduser().resolve()
    if not root.is_dir():
        print(f"Error: folder not found: {root}", file=sys.stderr)
        return 2

    print(f"Scanning recursively: {root} ...", flush=True)
    files = collect_media_recursive(root)
    if not files:
        print("No supported photos or videos found.")
        return 0

    total_bytes = sum(p.stat().st_size for p in files if p.exists())
    mb = total_bytes / (1024 * 1024)
    print(f"Found {len(files)} media file(s) ({mb:.1f} MB total).", flush=True)

    # Group preview by target album
    album_buckets: dict[str, list[Path]] = {}
    for p in files:
        aname = resolve_album_name(p, root, args.album.strip(), args.album_by_folder)
        album_buckets.setdefault(aname, []).append(p)

    if args.album.strip() or args.album_by_folder:
        print("Target albums:")
        for aname, plist in sorted(album_buckets.items()):
            label = aname or "(Timeline only)"
            print(f"  - {label}: {len(plist)} file(s)")

    if args.dry_run:
        print("Dry-run complete (no files uploaded).")
        return 0

    immich_url = (args.url or os.environ.get("IMMICH_URL") or "").strip()
    if not immich_url or "photos.example.com" in immich_url:
        print("Error: missing Immich URL. Pass --url https://<your-photos-domain> or set IMMICH_URL.", file=sys.stderr)
        return 2
    api_key = (args.api_key or os.environ.get("IMMICH_API_KEY") or "").strip()
    if not api_key or "REPLACE_WITH" in api_key:
        if sys.stdin.isatty():
            api_key = getpass.getpass("Enter your Immich API Key: ").strip()
        if not api_key:
            print("Error: missing Immich API Key. Pass --api-key or set IMMICH_API_KEY.", file=sys.stderr)
            return 2

    client = ImmichClient(immich_url, api_key, device_id="orangehub-folder-uploader")
    me = client.verify_auth()
    print(f"Connected to Immich as {me.get('name')} ({me.get('email')})", flush=True)

    db = StateDB(str(default_dir / "state.db"))

    # Resolve target album IDs upfront
    album_id_map: dict[str, str] = {}
    for aname in album_buckets:
        if aname:
            album_id_map[aname] = client.get_or_create_album(aname)
            print(f"Album ready: '{aname}' ({album_id_map[aname]})", flush=True)

    uploaded = 0
    skipped = 0
    failed = 0
    processed = 0
    total = len(files)
    album_asset_ids: dict[str, list[str]] = {}

    # Stream in batches of 40 so SHA-1 bulk-upload-check skips duplicates fast
    for i in range(0, total, 40):
        batch = files[i : i + 40]
        candidates = []
        for p in batch:
            try:
                sha_hex, sha_b64 = hash_file_sha1(p)
                if not args.no_local_cache and db.has_sha1(sha_b64):
                    aname = resolve_album_name(p, root, args.album.strip(), args.album_by_folder)
                    if aname:
                        row = db.conn.execute("SELECT asset_id FROM uploaded_sha1 WHERE sha1_b64 = ?", (sha_b64,)).fetchone()
                        if row and row[0]:
                            album_asset_ids.setdefault(aname, []).append(row[0])
                    skipped += 1
                    processed += 1
                    continue
                candidates.append((p, sha_hex, sha_b64))
            except Exception as e:
                print(f"  [FAIL hash] {p}: {e}", flush=True)
                failed += 1
                processed += 1

        if candidates:
            check_map = {}
            try:
                check_map = client.bulk_check([(str(idx), c[2]) for idx, c in enumerate(candidates)])
            except Exception as e:
                print(f"  [WARN] bulk-upload-check failed (will upload directly): {e}", flush=True)

            for idx, (p, sha_hex, sha_b64) in enumerate(candidates):
                aname = resolve_album_name(p, root, args.album.strip(), args.album_by_folder)
                action = check_map.get(str(idx), "accept")
                # If an album was requested and file is already on Immich, still upload (Immich returns duplicate + existing assetId)
                # only when we don't know its assetId; otherwise skip with zero upload bandwidth!
                if action == "reject" and not aname:
                    db.mark_sha1(sha_b64, p.name, p.stat().st_size, "")
                    skipped += 1
                    processed += 1
                    continue
                try:
                    asset_id, status = upload_with_retry(client, p, sha_hex, retries=3)
                    db.mark_sha1(sha_b64, p.name, p.stat().st_size, asset_id)
                    if aname and asset_id:
                        album_asset_ids.setdefault(aname, []).append(asset_id)
                    if status == "duplicate":
                        skipped += 1
                    else:
                        uploaded += 1
                except Exception as e:
                    print(f"  [FAIL] {p}: {e}", flush=True)
                    failed += 1
                processed += 1

        # Periodically flush album assignments every batch so partial runs still organize uploaded photos
        for aname, aids in list(album_asset_ids.items()):
            aid = album_id_map.get(aname)
            if aid and aids:
                try:
                    client.add_assets_to_album(aid, list(dict.fromkeys(aids)))
                    album_asset_ids[aname] = []
                except Exception as e:
                    print(f"  [WARN] add to album '{aname}' failed: {e}", flush=True)

        pct = int((processed / total) * 100)
        print(
            f"[{processed}/{total} ({pct}%)] uploaded={uploaded} skipped={skipped} failed={failed}",
            flush=True,
        )

    print(f"\nDone! uploaded={uploaded}, skipped={skipped}, failed={failed}")
    return 1 if failed > 0 else 0


if __name__ == "__main__":
    sys.exit(main())
