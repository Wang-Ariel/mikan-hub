#!/usr/bin/env python3
"""Optional Azure Blob Storage daily backup for Orange Hub.

Backs up Pingvin SQLite snapshot, Orange Hub SQLite snapshot, optional Immich
PostgreSQL dump, configs, Caddy fragment directories (caddy-conf.d,
caddy-site-addons), and uploads using the VM's System-Assigned Managed Identity.

Required environment variable:
  BACKUP_STORAGE_ACCOUNT  — target Azure Storage Account name
Optional environment variables:
  BACKUP_CONTAINER        — target container (default: backups)
  DEPLOY_DIR              — Orange Hub deployment directory (default: /opt/orange-hub)
  ALBUM_META_PATH         — optional host path to album-meta.json (default: ${DEPLOY_DIR}/data/family-hub/album-meta.json)
  BACKUP_AGE_RECIPIENT    — age public key for application-layer encryption before upload
  BACKUP_GPG_RECIPIENT    — GPG recipient key ID/fingerprint for application-layer encryption
                            (Private Caddy fragment dirs caddy-conf.d / caddy-site-addons are ONLY
                            included in cloud uploads when application-layer encryption is enabled.)
"""
import datetime
import gzip
import json
import os
import pathlib
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

STORAGE_ACCOUNT = os.environ.get("BACKUP_STORAGE_ACCOUNT", "").strip()
CONTAINER = os.environ.get("BACKUP_CONTAINER", "backups").strip() or "backups"
BASE_DIR = pathlib.Path(os.environ.get("DEPLOY_DIR", "/opt/orange-hub").strip() or "/opt/orange-hub")
AGE_RECIPIENT = os.environ.get("BACKUP_AGE_RECIPIENT", "").strip()
GPG_RECIPIENT = os.environ.get("BACKUP_GPG_RECIPIENT", "").strip()
DB_PATH = BASE_DIR / "data/pingvin/data/pingvin-share.db"
UPLOADS_DIR = BASE_DIR / "data/pingvin/data/uploads"
FAMILY_HUB_DB = BASE_DIR / "data/family-hub/family-hub.db"
EXPLICIT_ALBUM_META_PATH = os.environ.get("ALBUM_META_PATH", "").strip()
ALBUM_META_PATH = (
    pathlib.Path(EXPLICIT_ALBUM_META_PATH)
    if EXPLICIT_ALBUM_META_PATH
    else (BASE_DIR / "data/family-hub/album-meta.json")
)


def get_imds_token() -> str:
    # Azure Instance Metadata Service (link-local IMDS endpoint)
    url = (
        "http://169.254.169.254/metadata/identity/oauth2/token"
        "?api-version=2018-02-01&resource=https://storage.azure.com/"
    )
    req = urllib.request.Request(url, headers={"Metadata": "true"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode())["access_token"]


def upload_blob(token: str, blob_path: str, file_path: pathlib.Path) -> None:
    url = f"https://{STORAGE_ACCOUNT}.blob.core.windows.net/{CONTAINER}/{blob_path}"
    data = file_path.read_bytes()
    headers = {
        "Authorization": f"Bearer {token}",
        "x-ms-version": "2023-11-03",
        "x-ms-blob-type": "BlockBlob",
        "Content-Length": str(len(data)),
    }
    req = urllib.request.Request(url, data=data, headers=headers, method="PUT")
    with urllib.request.urlopen(req, timeout=300) as resp:
        assert resp.status in (200, 201), f"Upload failed: {resp.status}"


def sqlite_backup(src_path: pathlib.Path, dst_path: pathlib.Path) -> None:
    src = sqlite3.connect(str(src_path))
    dst = sqlite3.connect(str(dst_path))
    with dst:
        src.backup(dst)
    dst.close()
    src.close()


def main() -> None:
    if not STORAGE_ACCOUNT:
        sys.exit("ERROR: BACKUP_STORAGE_ACCOUNT environment variable is required.")

    ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")
    token = get_imds_token()

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = pathlib.Path(tmp)
        archive_path = tmp_dir / f"orange-hub-{ts}.tar.gz"

        meta_snap = None
        try:
            with open(ALBUM_META_PATH, "rb") as f:
                raw_meta = f.read()
        except FileNotFoundError:
            if EXPLICIT_ALBUM_META_PATH:
                sys.exit(f"ERROR: Configured ALBUM_META_PATH not found: {ALBUM_META_PATH}")
        else:
            json.loads(raw_meta.decode("utf-8"))
            meta_snap = tmp_dir / "album-meta.json"
            meta_snap.write_bytes(raw_meta)

        with tarfile.open(archive_path, "w:gz") as tar:
            if DB_PATH.exists():
                db_snap = tmp_dir / "pingvin-share.db"
                sqlite_backup(DB_PATH, db_snap)
                tar.add(db_snap, arcname="pingvin-share.db")

            if FAMILY_HUB_DB.exists():
                hub_snap = tmp_dir / "family-hub.db"
                sqlite_backup(FAMILY_HUB_DB, hub_snap)
                tar.add(hub_snap, arcname="family-hub.db")

            if meta_snap is not None:
                tar.add(meta_snap, arcname="album-meta.json")

            # Dump Immich Postgres database if container is running
            pg_check = subprocess.run(
                ["docker", "inspect", "-f", "{{.State.Running}}", "immich_postgres"],
                capture_output=True, text=True
            )
            if pg_check.returncode == 0 and pg_check.stdout.strip() == "true":
                dump = subprocess.run(
                    ["docker", "exec", "immich_postgres", "pg_dumpall", "--clean", "--if-exists", "--username=postgres"],
                    capture_output=True, check=True
                )
                pg_sql = tmp_dir / "immich-postgres.sql.gz"
                pg_sql.write_bytes(gzip.compress(dump.stdout))
                tar.add(pg_sql, arcname="immich-postgres.sql.gz")

            encrypt_enabled = bool(AGE_RECIPIENT or GPG_RECIPIENT)
            base_rels = ["docker-compose.yml", "Caddyfile", "immich/docker-compose.yml"]
            if encrypt_enabled:
                base_rels.extend(["caddy-conf.d", "caddy-site-addons"])
            else:
                print(
                    "[INFO] Application-layer encryption not configured (set BACKUP_AGE_RECIPIENT or "
                    "BACKUP_GPG_RECIPIENT to include private caddy-conf.d / caddy-site-addons in cloud archive); "
                    "excluding private Caddy fragments from unencrypted cloud upload.",
                    file=sys.stderr,
                )

            for rel in base_rels:
                p = BASE_DIR / rel
                if p.exists():
                    tar.add(p, arcname=rel)

            if UPLOADS_DIR.exists():
                tar.add(UPLOADS_DIR, arcname="uploads")

        upload_path = archive_path
        blob_name = f"daily/orange-hub-{ts}.tar.gz"
        if AGE_RECIPIENT:
            enc_path = tmp_dir / f"orange-hub-{ts}.tar.gz.age"
            subprocess.run(
                ["age", "-r", AGE_RECIPIENT, "-o", str(enc_path), str(archive_path)],
                check=True,
            )
            upload_path = enc_path
            blob_name = f"daily/orange-hub-{ts}.tar.gz.age"
        elif GPG_RECIPIENT:
            enc_path = tmp_dir / f"orange-hub-{ts}.tar.gz.gpg"
            subprocess.run(
                ["gpg", "--batch", "--yes", "--trust-model", "always", "-e", "-r", GPG_RECIPIENT, "-o", str(enc_path), str(archive_path)],
                check=True,
            )
            upload_path = enc_path
            blob_name = f"daily/orange-hub-{ts}.tar.gz.gpg"

        upload_blob(token, blob_name, upload_path)
        size_mb = upload_path.stat().st_size / (1024 * 1024)
        print(f"Backup uploaded: {CONTAINER}/{blob_name} ({size_mb:.2f} MB)")


if __name__ == "__main__":
    main()
