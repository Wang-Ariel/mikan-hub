#!/usr/bin/env bash
# Generic local backup for self-hosted Orange Hub (cloud-agnostic).
# Creates a consistent WAL-safe SQLite snapshot of Pingvin & Orange Hub DBs,
# optional Immich PostgreSQL dump, and configuration archive in BACKUP_DIR.
# Pipe or sync BACKUP_DIR with rclone, restic, S3, Backblaze B2, or an encrypted drive.
#
# Environment variables:
#   DEPLOY_DIR       — Orange Hub deployment directory (default: /opt/orange-hub)
#   BACKUP_DIR       — Target backup directory (default: ${DEPLOY_DIR}/backups)
#   RETENTION        — Number of most-recent archives to keep (default: 14)
#   ALBUM_META_PATH  — Optional host path to album-meta.json (default: ${DEPLOY_DIR}/data/family-hub/album-meta.json)
set -euo pipefail

DEPLOY_DIR="${DEPLOY_DIR:-/opt/orange-hub}"
BACKUP_DIR="${BACKUP_DIR:-${DEPLOY_DIR}/backups}"
RETENTION="${RETENTION:-14}"

PY_BIN=""
for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1 && "$cand" -B -c "import sys; assert sys.version_info[0] == 3" >/dev/null 2>&1; then
    PY_BIN="$cand"
    break
  fi
done
if [ -z "$PY_BIN" ]; then
  echo "ERROR: python3/python is required for consistent SQLite online backup." >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TS="$(date -u +%Y%m%d-%H%M%S)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

ARCHIVE="${BACKUP_DIR}/orange-hub-${TS}.tar.gz"

"$PY_BIN" -B - "$DEPLOY_DIR" "$TMP_DIR" "$ARCHIVE" <<'PYEOF'
import gzip
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import tarfile

base_dir = pathlib.Path(sys.argv[1])
tmp_dir = pathlib.Path(sys.argv[2])
archive_path = pathlib.Path(sys.argv[3])

def sqlite_backup(src_path: pathlib.Path, dst_path: pathlib.Path) -> None:
    src = sqlite3.connect(str(src_path))
    dst = sqlite3.connect(str(dst_path))
    with dst:
        src.backup(dst)
    dst.close()
    src.close()

explicit_meta = os.environ.get("ALBUM_META_PATH", "").strip()
album_meta = pathlib.Path(explicit_meta) if explicit_meta else (base_dir / "data/family-hub/album-meta.json")
if explicit_meta and not album_meta.is_file():
    sys.exit(f"ERROR: Configured ALBUM_META_PATH not found: {album_meta}")

meta_snap = None
if album_meta.is_file():
    with open(album_meta, "rb") as f:
        raw_meta = f.read()
    json.loads(raw_meta.decode("utf-8"))
    meta_snap = tmp_dir / "album-meta.json"
    meta_snap.write_bytes(raw_meta)

tmp_archive = archive_path.parent / f".{archive_path.name}.{os.getpid()}.tmp"
try:
    with tarfile.open(tmp_archive, "w:gz") as tar:
        pingvin_db = base_dir / "data/pingvin/data/pingvin-share.db"
        if pingvin_db.is_file():
            snap = tmp_dir / "pingvin-share.db"
            sqlite_backup(pingvin_db, snap)
            tar.add(snap, arcname="pingvin-share.db")

        hub_db = base_dir / "data/family-hub/family-hub.db"
        if hub_db.is_file():
            snap = tmp_dir / "family-hub.db"
            sqlite_backup(hub_db, snap)
            tar.add(snap, arcname="family-hub.db")

        if meta_snap is not None:
            tar.add(meta_snap, arcname="album-meta.json")

        pg_check = (
            subprocess.run(
                ["docker", "inspect", "-f", "{{.State.Running}}", "immich_postgres"],
                capture_output=True, text=True,
            )
            if shutil.which("docker")
            else None
        )
        if pg_check and pg_check.returncode == 0 and pg_check.stdout.strip() == "true":
            dump = subprocess.run(
                ["docker", "exec", "immich_postgres", "pg_dumpall", "--clean", "--if-exists", "--username=postgres"],
                capture_output=True, check=True,
            )
            pg_sql = tmp_dir / "immich-postgres.sql.gz"
            pg_sql.write_bytes(gzip.compress(dump.stdout))
            tar.add(pg_sql, arcname="immich-postgres.sql.gz")

        for rel in (
            "docker-compose.yml",
            "Caddyfile",
            "immich/docker-compose.yml",
            "caddy-conf.d",
            "caddy-site-addons",
        ):
            p = base_dir / rel
            if p.exists():
                tar.add(p, arcname=rel)

        uploads_dir = base_dir / "data/pingvin/data/uploads"
        if uploads_dir.exists():
            tar.add(uploads_dir, arcname="uploads")

    os.chmod(tmp_archive, 0o600)
    os.replace(tmp_archive, archive_path)
except BaseException:
    try:
        tmp_archive.unlink()
    except OSError:
        pass
    raise
size_mb = archive_path.stat().st_size / (1024 * 1024)
print(f"[backup-local] Created {archive_path} ({size_mb:.2f} MB)")
PYEOF

# Prune older archives beyond RETENTION
if [[ "$RETENTION" =~ ^[0-9]+$ ]] && [ "$RETENTION" -gt 0 ]; then
  ls -1t "${BACKUP_DIR}"/orange-hub-*.tar.gz 2>/dev/null | tail -n +"$((RETENTION + 1))" | xargs -r rm -f
fi
