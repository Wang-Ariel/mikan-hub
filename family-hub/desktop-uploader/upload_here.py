#!/usr/bin/env python3
r"""
Mikan Hub Zero-Config Recursive Photo Uploader
Drop this folder (or these 3 files) into ANY photo directory and double-click Start_Upload_Here.bat!

Features:
  - Zero configuration: reads your pre-bound Immich URL & API key from uploader_config.json
  - Recursively scans EVERY subfolder for photos, RAW (CR2/CR3/DNG/ARW/NEF/RAF), and videos (MOV/MP4)
  - Resume-safe: local SQLite ledger + Immich SHA-1 dedup automatically skips already-uploaded files
  - Streaming 256KB uploads (low RAM even for 4K videos) with 3x automatic retry
  - Safe: NEVER modifies or deletes your local photos!
"""

from __future__ import annotations

import base64
import datetime
import hashlib
import http.client
import json
import mimetypes
import os
import sqlite3
import sys
import time
import urllib.parse
import uuid
from pathlib import Path

RAW_EXTS = {".cr2", ".cr3", ".dng", ".raw", ".arw", ".nef", ".raf", ".orf"}
STANDARD_IMG_EXTS = {".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp"}
VIDEO_EXTS = {".mov", ".mp4", ".m4v", ".avi", ".mts"}
MEDIA_EXTS = STANDARD_IMG_EXTS | RAW_EXTS | VIDEO_EXTS
SKIP_DIRS = {"SYSTEM VOLUME INFORMATION", "$RECYCLE.BIN", "@EADIR", "__MACOSX", "THUMBS", ".GIT"}


class StateDB:
    def __init__(self, db_path: Path):
        db_path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(db_path), timeout=30)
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
        self.conn.commit()

    def get_asset_id(self, sha1_b64: str):
        row = self.conn.execute("SELECT asset_id FROM uploaded_sha1 WHERE sha1_b64 = ?", (sha1_b64,)).fetchone()
        return row[0] if row is not None else None

    def has_sha1(self, sha1_b64: str) -> bool:
        return self.conn.execute("SELECT 1 FROM uploaded_sha1 WHERE sha1_b64 = ?", (sha1_b64,)).fetchone() is not None

    def mark_sha1(self, sha1_b64: str, file_name: str, file_size: int, asset_id: str = "") -> None:
        now = datetime.datetime.now(datetime.timezone.utc).isoformat()
        self.conn.execute(
            "INSERT OR REPLACE INTO uploaded_sha1 (sha1_b64, file_name, file_size, asset_id, uploaded_at) VALUES (?, ?, ?, ?, ?)",
            (sha1_b64, file_name, file_size, asset_id or "", now),
        )
        self.conn.commit()


class ImmichClient:
    def __init__(self, base_url: str, api_key: str):
        self.base_url = base_url.rstrip("/")
        self.parsed = urllib.parse.urlparse(self.base_url)
        self.api_key = api_key.strip()
        self.device_id = "familyhub-pc-uploader"

    def _connect(self, timeout: int = 60):
        port = self.parsed.port or (443 if self.parsed.scheme == "https" else 80)
        if self.parsed.scheme == "https":
            return http.client.HTTPSConnection(self.parsed.hostname, port, timeout=timeout)
        return http.client.HTTPConnection(self.parsed.hostname, port, timeout=timeout)

    def _path(self, suffix: str) -> str:
        return f"{self.parsed.path.rstrip('/')}{suffix}"

    def request_json(self, method: str, suffix: str, payload=None, timeout: int = 30):
        conn = self._connect(timeout=timeout)
        try:
            headers = {"x-api-key": self.api_key, "Accept": "application/json"}
            body = None
            if payload is not None:
                body = json.dumps(payload).encode("utf-8")
                headers["Content-Type"] = "application/json"
            conn.request(method, self._path(suffix), body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status >= 400:
                raise RuntimeError(f"HTTP {resp.status}: {raw.decode('utf-8', 'replace')[:200]}")
            return json.loads(raw.decode("utf-8")) if raw else {}
        finally:
            conn.close()

    def verify_auth(self):
        return self.request_json("GET", "/api/users/me")

    def bulk_check(self, items: list) -> dict:
        out = {}
        for i in range(0, len(items), 100):
            chunk = items[i : i + 100]
            res = self.request_json(
                "POST",
                "/api/assets/bulk-upload-check",
                {"assets": [{"id": cid, "checksum": sha1} for cid, sha1 in chunk]},
            )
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
            self.request_json("PUT", f"/api/albums/{album_id}/assets", {"ids": asset_ids[i : i + 200]})

    def stream_upload_file(self, file_path: Path, sha1_hex: str) -> tuple[str, str]:
        st = file_path.stat()
        mtime_iso = datetime.datetime.fromtimestamp(st.st_mtime, tz=datetime.timezone.utc).isoformat()
        device_asset_id = f"{self.device_id}-{file_path.name}-{st.st_size}-{int(st.st_mtime)}"
        mime = mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
        boundary = f"----FamilyHubUpload{uuid.uuid4().hex}"
        safe_name = file_path.name.replace('"', "_")

        head_parts = []
        for k, v in (
            ("deviceAssetId", device_asset_id),
            ("deviceId", self.device_id),
            ("fileCreatedAt", mtime_iso),
            ("fileModifiedAt", mtime_iso),
            ("isFavorite", "false"),
        ):
            head_parts.append(
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n"
            )
        head_parts.append(
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"assetData\"; filename=\"{safe_name}\"\r\n"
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
                raise RuntimeError(f"HTTP {resp.status}: {raw.decode('utf-8', 'replace')[:200]}")
            data = json.loads(raw.decode("utf-8")) if raw else {}
            status = data.get("status") or ("duplicate" if resp.status == 200 else "created")
            return (data.get("id") or "", status)
        finally:
            conn.close()


def hash_sha1(path: Path) -> tuple[str, str]:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(256 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest(), base64.b64encode(h.digest()).decode("ascii")


def collect_media(
    root: Path,
    skip_dup_raw: bool = True,
    skip_all_raw: bool = False,
    stats: dict | None = None,
) -> list[Path]:
    all_candidates: list[Path] = []
    std_by_dir: set[tuple[Path, str]] = set()
    std_by_time: set[tuple[str, int]] = set()

    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith(".") and d.upper() not in SKIP_DIRS)
        cur_dir = Path(dirpath)
        for fn in sorted(filenames):
            if fn.startswith(".") or fn.startswith("._"):
                continue
            p = cur_dir / fn
            ext = p.suffix.lower()
            if ext not in MEDIA_EXTS:
                continue
            all_candidates.append(p)
            if ext in STANDARD_IMG_EXTS:
                stem_l = p.stem.lower()
                std_by_dir.add((cur_dir, stem_l))
                try:
                    t_bucket = int(p.stat().st_mtime // 10)
                    std_by_time.add((stem_l, t_bucket))
                except OSError:
                    pass

    out: list[Path] = []
    skipped_raw = 0
    skipped_raw_bytes = 0
    for p in all_candidates:
        ext = p.suffix.lower()
        if ext in RAW_EXTS:
            if skip_all_raw:
                skipped_raw += 1
                try:
                    skipped_raw_bytes += p.stat().st_size
                except OSError:
                    pass
                continue
            if skip_dup_raw:
                stem_l = p.stem.lower()
                has_pair = (p.parent, stem_l) in std_by_dir
                if not has_pair:
                    try:
                        tb = int(p.stat().st_mtime // 10)
                        has_pair = (
                            (stem_l, tb) in std_by_time
                            or (stem_l, tb - 1) in std_by_time
                            or (stem_l, tb + 1) in std_by_time
                        )
                    except OSError:
                        pass
                if has_pair:
                    skipped_raw += 1
                    try:
                        skipped_raw_bytes += p.stat().st_size
                    except OSError:
                        pass
                    continue
        out.append(p)

    if stats is not None:
        stats["skipped_raw"] = skipped_raw
        stats["skipped_raw_bytes"] = skipped_raw_bytes
    return out


def upload_retry(client: ImmichClient, path: Path, sha_hex: str) -> tuple[str, str]:
    last = None
    for attempt in range(1, 4):
        try:
            return client.stream_upload_file(path, sha_hex)
        except Exception as e:
            last = e
            if attempt < 3:
                print(f"  [重试 {attempt}/3] {path.name}: {e}", flush=True)
                time.sleep(attempt * 2)
    raise last


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    script_dir = Path(__file__).resolve().parent
    cfg_path = script_dir / "uploader_config.json"
    if not cfg_path.is_file():
        print("找不到配置文件 uploader_config.json，请确保 3 个文件放在一起！", file=sys.stderr)
        return 2

    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    immich_url = str(cfg.get("immichUrl") or "").strip()
    api_key = str(cfg.get("apiKey") or "").strip()
    if not immich_url or not api_key:
        print("配置文件缺少云相册地址或密钥，请从 Mikan Hub 重新下载工具包。", file=sys.stderr)
        return 2

    # Default target folder = current working directory (or folder passed as CLI arg)
    target_root = Path(sys.argv[1]).expanduser().resolve() if len(sys.argv) > 1 and not sys.argv[1].startswith("-") else Path.cwd().resolve()
    by_folder = "--album-by-folder" in sys.argv
    non_interactive = "--yes" in sys.argv
    include_all_raw = "--include-raw" in sys.argv
    skip_all_raw = "--no-raw" in sys.argv

    print("============================================================")
    print("  Mikan Hub 云相册 · 文件夹递归批量上传工具（开箱即用）")
    print("============================================================")
    print(f"扫描目录：{target_root}")
    scan_stats: dict = {}
    files = collect_media(
        target_root,
        skip_dup_raw=not include_all_raw,
        skip_all_raw=skip_all_raw,
        stats=scan_stats,
    )
    if scan_stats.get("skipped_raw", 0) > 0:
        saved_gb = scan_stats.get("skipped_raw_bytes", 0) / (1024 * 1024 * 1024)
        print(
            f"已自动跳过 {scan_stats['skipped_raw']} 个已有同名 JPG 的重复 RAW 文件"
            f"（节省约 {saved_gb:.2f} GB；无 JPG 的纯 RAW 仍会自动保留上传）"
        )
    if not files:
        print("该目录及所有子目录下没有找到支持的照片或视频。")
        return 0

    total_mb = sum(p.stat().st_size for p in files if p.exists()) / (1024 * 1024)
    print(f"共找到 {len(files)} 个照片/视频文件（总计 {total_mb:.1f} MB）")

    if not non_interactive and not by_folder and sys.stdin.isatty():
        print("")
        print("请选择上传方式（直接按回车默认选 1）：")
        print("  [1] 仅上传到主时间线（不建相册，自动去重）")
        print("  [2] 按「一级子文件夹名称」自动建对应相册")
        choice = input("请输入 1 或 2 后回车 [默认 1]: ").strip()
        if choice == "2":
            by_folder = True

    client = ImmichClient(immich_url, api_key)
    print("\n正在连接云相册...", flush=True)
    me = client.verify_auth()
    print(f"已登录：{me.get('name') or me.get('email')} ({me.get('email')})", flush=True)

    base_local_data = Path(os.environ.get("LOCALAPPDATA", str(Path.home())))
    state_dir = base_local_data / "MikanHubPhotoUploader"
    if not (state_dir / "state.db").is_file():
        # 沿用改名前的断点续传状态，已上传的文件不会重复上传
        for legacy_state_dir in (base_local_data / "OrangeHubPhotoUploader", base_local_data / "FamilyHubPhotoUploader"):
            if (legacy_state_dir / "state.db").is_file():
                state_dir = legacy_state_dir
                break
    db = StateDB(state_dir / "state.db")

    album_id_map = {}
    if by_folder:
        folder_names = sorted({
            p.relative_to(target_root).parts[0] if len(p.relative_to(target_root).parts) >= 2 else target_root.name
            for p in files
        })
        for fn in folder_names:
            album_id_map[fn] = client.get_or_create_album(fn)
            print(f"相册就绪：{fn}", flush=True)

    uploaded = 0
    skipped = 0
    failed = 0
    processed = 0
    total = len(files)
    pending_album_ids: dict[str, list[str]] = {}

    print(f"开始处理：共 {total} 个文件（先逐个校验指纹并去重，已上传过的会自动跳过）...", flush=True)

    for i in range(0, total, 40):
        batch = files[i : i + 40]
        candidates = []
        for idx_in_batch, p in enumerate(batch):
            aname = ""
            if by_folder:
                rel = p.relative_to(target_root)
                aname = rel.parts[0] if len(rel.parts) >= 2 else target_root.name
            try:
                if (processed + idx_in_batch) == 0 or (idx_in_batch % 10 == 0):
                    print(f"  [校验中 {processed + 1}/{total}] {p.name}...", flush=True)
                sha_hex, sha_b64 = hash_sha1(p)
                if db.has_sha1(sha_b64):
                    if aname:
                        aid = db.get_asset_id(sha_b64)
                        if aid:
                            pending_album_ids.setdefault(aname, []).append(aid)
                    skipped += 1
                    processed += 1
                    continue
                candidates.append((p, sha_hex, sha_b64, aname))
            except Exception as e:
                print(f"  [读取失败] {p.name}: {e}", flush=True)
                failed += 1
                processed += 1

        if candidates:
            check_map = {}
            try:
                print(f"  [云端去重] 正在比对本批 {len(candidates)} 个文件...", flush=True)
                check_map = client.bulk_check([(str(idx), c[2]) for idx, c in enumerate(candidates)])
            except Exception:
                pass

            for idx, (p, sha_hex, sha_b64, aname) in enumerate(candidates):
                if check_map.get(str(idx)) == "reject" and not aname:
                    db.mark_sha1(sha_b64, p.name, p.stat().st_size, "")
                    skipped += 1
                    processed += 1
                    continue
                try:
                    size_mb = p.stat().st_size / (1024 * 1024)
                    print(f"  [上传中 {processed + 1}/{total}] {p.name} ({size_mb:.1f} MB)...", flush=True)
                    asset_id, status = upload_retry(client, p, sha_hex)
                    db.mark_sha1(sha_b64, p.name, p.stat().st_size, asset_id)
                    if aname and asset_id:
                        pending_album_ids.setdefault(aname, []).append(asset_id)
                    if status == "duplicate":
                        skipped += 1
                    else:
                        uploaded += 1
                except Exception as e:
                    print(f"  [上传失败] {p.name}: {e}", flush=True)
                    failed += 1
                processed += 1

        for aname, aids in list(pending_album_ids.items()):
            alb_id = album_id_map.get(aname)
            if alb_id and aids:
                try:
                    client.add_assets_to_album(alb_id, list(dict.fromkeys(aids)))
                    pending_album_ids[aname] = []
                except Exception as e:
                    print(f"  [加入相册提醒] {aname}: {e}", flush=True)

        pct = int((processed / total) * 100)
        print(f"进度：[{processed}/{total} ({pct}%)] 新增 {uploaded} | 跳过重复 {skipped} | 失败 {failed}", flush=True)

    print("\n============================================================")
    print(f"全部完成！新增上传：{uploaded} 张，自动跳过重复：{skipped} 张，失败：{failed} 张")
    print("============================================================")
    return 1 if failed > 0 else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n已手动中断上传（已上传的照片已自动记录，下次运行会自动跳过续传）。")
        sys.exit(130)
    except Exception as exc:
        print(f"\n[运行出错] {exc}", file=sys.stderr)
        sys.exit(1)
