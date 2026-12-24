import base64
import hashlib
import importlib.util
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
HELPER_PATH = REPO_ROOT / "scripts" / "android-publish-helper.py"
# android/ 源码变更须同步递增 baseVersionCode（PR 门禁），日常小修只升 patch。
GRADLE_VERSION_NAME = "0.1.4"
GRADLE_BASE_VERSION_CODE = 5


def load_helper():
    spec = importlib.util.spec_from_file_location("android_publish_helper", str(HELPER_PATH))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestAndroidPublishHelperShareViews(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_helper()

    def _create_db(self, db_path: str, share_id: str, views: int = 5):
        conn = sqlite3.connect(db_path)
        try:
            conn.executescript(
                """
                PRAGMA journal_mode = WAL;
                CREATE TABLE User (id TEXT PRIMARY KEY, email TEXT NOT NULL, isAdmin INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE Share (
                    id TEXT PRIMARY KEY,
                    createdAt INTEGER NOT NULL,
                    name TEXT,
                    description TEXT,
                    creatorId TEXT NOT NULL,
                    expiration INTEGER NOT NULL,
                    uploadLocked INTEGER NOT NULL DEFAULT 1,
                    isZipReady INTEGER NOT NULL DEFAULT 0,
                    views INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE File (
                    id TEXT PRIMARY KEY,
                    createdAt INTEGER NOT NULL,
                    name TEXT NOT NULL,
                    size TEXT NOT NULL,
                    shareId TEXT NOT NULL
                );
                """
            )
            conn.execute("INSERT INTO User (id, email, isAdmin) VALUES ('admin-1', 'admin@example.com', 1)")
            conn.execute(
                "INSERT INTO Share (id, createdAt, name, description, creatorId, expiration, uploadLocked, isZipReady, views) "
                "VALUES (?, 2000, 'Orange Hub 安卓 App v2.3.2', 'Orange Hub 安卓客户端 v2.3.2 (versionCode=8, sha256="
                + ("a" * 64)
                + ")', 'admin-1', 0, 1, 0, ?)",
                (share_id, views),
            )
            conn.execute(
                "INSERT INTO File (id, createdAt, name, size, shareId) VALUES ('file-cand-1', 2000, 'FamilyHub-v2.3.2.apk', '1234', ?)",
                (share_id,),
            )
            conn.commit()
        finally:
            conn.close()

    def test_resolve_app_name_maps_legacy_brand_names_to_mikan_hub(self):
        for raw in (None, "", "  ", "Orange Hub", "orange hub", " Family Hub ", "Pingvin Share"):
            self.assertEqual(self.mod.resolve_app_name(raw), "Mikan Hub", repr(raw))
        self.assertEqual(self.mod.resolve_app_name(" Our Family Cloud "), "Our Family Cloud")
        apply_path = os.path.join(REPO_ROOT, "patches", "pingvin", "apply.py")
        spec = importlib.util.spec_from_file_location("pingvin_apply_for_test", apply_path)
        apply_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(apply_mod)
        self.assertEqual(apply_mod.resolve_app_name("Orange Hub"), "Mikan Hub")
        self.assertEqual(apply_mod.resolve_app_name("Our Family Cloud"), "Our Family Cloud")

    def test_share_snapshots_match_ignores_views_only(self):
        a = {
            "id": {"t": "text", "v": "family-hub-android"},
            "name": {"t": "text", "v": "Orange Hub 安卓 App v2.3.2"},
            "views": {"t": "int", "v": 10},
        }
        b_views_inc = {
            "id": {"t": "text", "v": "family-hub-android"},
            "name": {"t": "text", "v": "Orange Hub 安卓 App v2.3.2"},
            "views": {"t": "int", "v": 11},
        }
        c_name_changed = {
            "id": {"t": "text", "v": "family-hub-android"},
            "name": {"t": "text", "v": "Tampered"},
            "views": {"t": "int", "v": 10},
        }
        self.assertTrue(self.mod.share_snapshots_match(a, b_views_inc))
        self.assertFalse(self.mod.share_snapshots_match(a, c_name_changed))
        self.assertFalse(self.mod.share_snapshots_match(None, a))

    def test_immediate_guards_allow_views_increment_and_block_other_edits(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "pingvin.db")
            share_dir = os.path.join(tmp, "uploads", "family-hub-android")
            os.makedirs(share_dir, exist_ok=True)
            old_file = os.path.join(share_dir, "file-old-1")
            with open(old_file, "wb") as f:
                f.write(b"old-apk-bytes")

            share_id = "family-hub-android"
            self._create_db(db_path, share_id, views=5)
            snap = self.mod.read_live_db_share_state(db_path, share_id)

            # Simulate verification download incrementing Share.views
            conn = sqlite3.connect(db_path)
            conn.execute("UPDATE Share SET views = views + 1 WHERE id = ?", (share_id,))
            conn.commit()
            conn.close()

            matched, val = self.mod.run_under_immediate_snapshot_guard(
                db_path=db_path,
                share_id=share_id,
                expected_share_full=snap["shareFull"],
                expected_files_full=snap["filesFull"],
                action_fn=lambda _cur: "ok",
            )
            self.assertTrue(matched)
            self.assertEqual(val, "ok")

            status, skipped = self.mod.cleanup_superseded_files_under_immediate_guard(
                db_path=db_path,
                share_id=share_id,
                real_share_dir=os.path.realpath(share_dir),
                keep_file_id="file-cand-1",
                cleanup_file_ids=["file-old-1"],
                expected_share_full=snap["shareFull"],
                expected_files_full=snap["filesFull"],
            )
            self.assertEqual(status, "cleaned")
            self.assertEqual(skipped, [])
            self.assertFalse(os.path.exists(old_file))

            # Now mutate a non-volatile column (description) -> MUST fail closed
            with open(old_file, "wb") as f:
                f.write(b"old-apk-bytes-2")
            conn = sqlite3.connect(db_path)
            conn.execute("UPDATE Share SET description = 'mutated' WHERE id = ?", (share_id,))
            conn.commit()
            conn.close()

            matched2, _ = self.mod.run_under_immediate_snapshot_guard(
                db_path=db_path,
                share_id=share_id,
                expected_share_full=snap["shareFull"],
                expected_files_full=snap["filesFull"],
                action_fn=lambda _cur: "should-not-run",
            )
            self.assertFalse(matched2)

            status2, _ = self.mod.cleanup_superseded_files_under_immediate_guard(
                db_path=db_path,
                share_id=share_id,
                real_share_dir=os.path.realpath(share_dir),
                keep_file_id="file-cand-1",
                cleanup_file_ids=["file-old-1"],
                expected_share_full=snap["shareFull"],
                expected_files_full=snap["filesFull"],
            )
            self.assertEqual(status2, "snapshot_mismatch")
            self.assertTrue(os.path.exists(old_file))

    def test_conditional_rollback_preserves_live_views_and_protects_other_columns(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "pingvin.db")
            share_id = "family-hub-android"
            self._create_db(db_path, share_id, views=10)

            # Capture previous snapshot (v2.3.1, views=10)
            conn = sqlite3.connect(db_path)
            conn.execute(
                "UPDATE Share SET name = 'Orange Hub 安卓 App v2.3.1', description = 'prev-desc', createdAt = 1000, views = 10 WHERE id = ?",
                (share_id,),
            )
            conn.execute("DELETE FROM File WHERE shareId = ?", (share_id,))
            conn.execute(
                "INSERT INTO File (id, createdAt, name, size, shareId) VALUES ('file-prev-1', 1000, 'FamilyHub-v2.3.1.apk', '999', ?)",
                (share_id,),
            )
            conn.commit()
            conn.close()
            prev_snap = self.mod.read_live_db_share_state(db_path, share_id)

            # Advance DB to candidate release (v2.3.2, views still 10 at commit)
            conn = sqlite3.connect(db_path)
            conn.execute(
                "UPDATE Share SET name = 'Orange Hub 安卓 App v2.3.2', description = 'cand-desc', createdAt = 2000 WHERE id = ?",
                (share_id,),
            )
            conn.execute("DELETE FROM File WHERE shareId = ?", (share_id,))
            conn.execute(
                "INSERT INTO File (id, createdAt, name, size, shareId) VALUES ('file-cand-2', 2000, 'FamilyHub-v2.3.2.apk', '2222', ?)",
                (share_id,),
            )
            conn.commit()
            conn.close()
            cand_snap = self.mod.read_live_db_share_state(db_path, share_id)

            # Concurrent downloads increment live Share.views from 10 -> 17 before rollback triggers
            conn = sqlite3.connect(db_path)
            conn.execute("UPDATE Share SET views = 17 WHERE id = ?", (share_id,))
            conn.commit()
            conn.close()

            rolled_back = self.mod.conditional_rollback_db(
                db_path=db_path,
                share_id=share_id,
                candidate_file_id="file-cand-2",
                candidate_share_desc="cand-desc",
                prev_share={},
                prev_files=[],
                candidate_share_full=cand_snap["shareFull"],
                candidate_files_full=cand_snap["filesFull"],
                prev_share_full=prev_snap["shareFull"],
                prev_files_full=prev_snap["filesFull"],
            )
            self.assertTrue(rolled_back, "Rollback MUST succeed when only volatile Share.views changed")

            conn = sqlite3.connect(db_path)
            srow = conn.execute(
                "SELECT name, description, createdAt, views FROM Share WHERE id = ?",
                (share_id,),
            ).fetchone()
            frows = conn.execute("SELECT id, name, size FROM File WHERE shareId = ?", (share_id,)).fetchall()
            conn.close()

            self.assertEqual(srow[0], "Orange Hub 安卓 App v2.3.1")
            self.assertEqual(srow[1], "prev-desc")
            self.assertEqual(srow[2], 1000)
            self.assertEqual(srow[3], 17, "Rollback MUST preserve live Share.views (17) instead of overwriting with old snapshot (10)")
            self.assertEqual(frows, [("file-prev-1", "FamilyHub-v2.3.1.apk", "999")])

            # Now simulate candidate with a mutated non-volatile column (description) -> rollback MUST fail closed!
            conn = sqlite3.connect(db_path)
            conn.execute(
                "UPDATE Share SET name = 'Orange Hub 安卓 App v2.3.2', description = 'tampered-desc', createdAt = 2000, views = 20 WHERE id = ?",
                (share_id,),
            )
            conn.execute("DELETE FROM File WHERE shareId = ?", (share_id,))
            conn.execute(
                "INSERT INTO File (id, createdAt, name, size, shareId) VALUES ('file-cand-2', 2000, 'FamilyHub-v2.3.2.apk', '2222', ?)",
                (share_id,),
            )
            conn.commit()
            conn.close()

            rolled_back_tampered = self.mod.conditional_rollback_db(
                db_path=db_path,
                share_id=share_id,
                candidate_file_id="file-cand-2",
                candidate_share_desc="cand-desc",
                prev_share={},
                prev_files=[],
                candidate_share_full=cand_snap["shareFull"],
                candidate_files_full=cand_snap["filesFull"],
                prev_share_full=prev_snap["shareFull"],
                prev_files_full=prev_snap["filesFull"],
            )
            self.assertFalse(rolled_back_tampered, "Rollback MUST fail closed when any non-volatile Share column changed")

            # Also fail closed when File row changed
            conn = sqlite3.connect(db_path)
            conn.execute("UPDATE Share SET description = 'cand-desc' WHERE id = ?", (share_id,))
            conn.execute("UPDATE File SET size = '9999' WHERE shareId = ?", (share_id,))
            conn.commit()
            conn.close()

            rolled_back_file_edit = self.mod.conditional_rollback_db(
                db_path=db_path,
                share_id=share_id,
                candidate_file_id="file-cand-2",
                candidate_share_desc="cand-desc",
                prev_share={},
                prev_files=[],
                candidate_share_full=cand_snap["shareFull"],
                candidate_files_full=cand_snap["filesFull"],
                prev_share_full=prev_snap["shareFull"],
                prev_files_full=prev_snap["filesFull"],
            )
            self.assertFalse(rolled_back_file_edit, "Rollback MUST fail closed when any File column changed")

    def test_production_origin_pin_requires_pin_and_avoids_recursion(self):
        # 1. Unpinned production call must fail closed
        old_env = os.environ.pop("EXPECTED_RELAY_URL", None)
        try:
            with self.assertRaises(ValueError):
                self.mod.validate_origin_url(
                    "https://relay.orangehub.dev",
                    require_production_relay=True,
                )

            # 2. Explicit expected_origin match succeeds
            norm, tup = self.mod.validate_origin_url(
                "https://relay.orangehub.dev/",
                require_production_relay=True,
                expected_origin="https://relay.orangehub.dev",
            )
            self.assertEqual(norm, "https://relay.orangehub.dev")
            self.assertEqual(tup, ("https", "relay.orangehub.dev", 443))

            # 3. Mismatched origin is rejected
            with self.assertRaises(ValueError):
                self.mod.validate_origin_url(
                    "https://other.orangehub.dev",
                    require_production_relay=True,
                    expected_origin="https://relay.orangehub.dev",
                )

            # 4. EXPECTED_RELAY_URL env var must NOT trigger RecursionError
            os.environ["EXPECTED_RELAY_URL"] = "https://relay.orangehub.dev"
            norm_env, _ = self.mod.validate_origin_url(
                "https://relay.orangehub.dev",
                require_production_relay=True,
            )
            self.assertEqual(norm_env, "https://relay.orangehub.dev")

            with self.assertRaises(ValueError):
                self.mod.validate_origin_url(
                    "https://evil.orangehub.dev",
                    require_production_relay=True,
                )
        finally:
            if old_env is not None:
                os.environ["EXPECTED_RELAY_URL"] = old_env
            else:
                os.environ.pop("EXPECTED_RELAY_URL", None)


class TestAndroidVersionDecoupling(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_helper()
        cls.gradle_path = REPO_ROOT / "android" / "app" / "build.gradle.kts"
        ci_deploy_spec = importlib.util.spec_from_file_location(
            "ci_deploy_to_vm", str(REPO_ROOT / "scripts" / "ci-deploy-to-vm.py")
        )
        cls.ci_deploy = importlib.util.module_from_spec(ci_deploy_spec)
        ci_deploy_spec.loader.exec_module(cls.ci_deploy)

    def test_gradle_defaults_are_v011_and_base_vc_2(self):
        gradle_text = self.gradle_path.read_text(encoding="utf-8")
        ver_name, base_code = self.mod.parse_gradle_version_defaults(gradle_text)
        self.assertEqual(ver_name, GRADLE_VERSION_NAME)
        self.assertEqual(base_code, GRADLE_BASE_VERSION_CODE)

        eff_unset, off_unset, ovr_unset = self.mod.resolve_effective_version_code(base_code)
        self.assertEqual((eff_unset, off_unset, ovr_unset), (GRADLE_BASE_VERSION_CODE, 0, None))

        eff_zero, off_zero, ovr_zero = self.mod.resolve_effective_version_code(base_code, offset_raw="0")
        self.assertEqual((eff_zero, off_zero, ovr_zero), (GRADLE_BASE_VERSION_CODE, 0, None))

    def test_offset_13_upgrades_seamlessly_over_vc_13(self):
        gradle_text = self.gradle_path.read_text(encoding="utf-8")
        ver_name, base_code = self.mod.parse_gradle_version_defaults(gradle_text)
        eff_code, off, ovr = self.mod.resolve_effective_version_code(base_code, offset_raw="13")
        self.assertEqual(ver_name, GRADLE_VERSION_NAME)
        self.assertEqual(eff_code, GRADLE_BASE_VERSION_CODE + 13)
        self.assertGreater(eff_code, 13)
        self.assertEqual(off, 13)
        self.assertIsNone(ovr)

        # ci-deploy-to-vm.py must compute the identical effective versionCode
        self.assertEqual(self.ci_deploy.read_gradle_version_code(str(REPO_ROOT)), GRADLE_BASE_VERSION_CODE)
        self.assertEqual(
            self.ci_deploy.read_gradle_version_code(str(REPO_ROOT), offset_raw="13"),
            GRADLE_BASE_VERSION_CODE + 13,
        )

    def test_override_precedence_and_invalid_input_rejection(self):
        eff, off, ovr = self.mod.resolve_effective_version_code(1, offset_raw="13", override_raw="20")
        self.assertEqual((eff, off, ovr), (20, 13, 20))
        self.assertEqual(
            self.ci_deploy.read_gradle_version_code(str(REPO_ROOT), offset_raw="13", override_raw="20"),
            20,
        )

        # Invalid offsets (negative, non-numeric, float, signed plus, overflow)
        for bad_offset in ("-1", "-13", "abc", "1.5", "+13", "2147483647", "999999999999"):
            with self.assertRaises(ValueError, msg=f"Expected ValueError for offset={bad_offset!r}"):
                self.mod.resolve_effective_version_code(1, offset_raw=bad_offset)
            with self.assertRaises(RuntimeError, msg=f"Expected RuntimeError in ci-deploy for offset={bad_offset!r}"):
                self.ci_deploy.read_gradle_version_code(str(REPO_ROOT), offset_raw=bad_offset)

        # Invalid overrides (zero, negative, non-numeric, overflow)
        for bad_override in ("0", "-5", "abc", "1.5", "+20", "999999999999"):
            with self.assertRaises(ValueError, msg=f"Expected ValueError for override={bad_override!r}"):
                self.mod.resolve_effective_version_code(1, offset_raw="0", override_raw=bad_override)
            with self.assertRaises(RuntimeError, msg=f"Expected RuntimeError in ci-deploy for override={bad_override!r}"):
                self.ci_deploy.read_gradle_version_code(str(REPO_ROOT), offset_raw="0", override_raw=bad_override)

    def test_publish_helper_accepts_v010_vc14_upgrade_over_v240_vc13(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "pingvin.db")
            share_id = "orange-hub-android"
            share_dir = os.path.join(tmp, "uploads", share_id)
            os.makedirs(share_dir, exist_ok=True)

            old_apk_bytes = b"old-v2.4.0-apk"
            old_sha = self.mod.hashlib.sha256(old_apk_bytes).hexdigest()
            with open(os.path.join(share_dir, "file-v240"), "wb") as f:
                f.write(old_apk_bytes)

            conn = sqlite3.connect(db_path)
            try:
                conn.executescript(
                    """
                    PRAGMA journal_mode = WAL;
                    CREATE TABLE User (id TEXT PRIMARY KEY, email TEXT NOT NULL, isAdmin INTEGER NOT NULL DEFAULT 0);
                    CREATE TABLE Share (
                        id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, name TEXT, description TEXT,
                        creatorId TEXT NOT NULL, expiration INTEGER NOT NULL, uploadLocked INTEGER NOT NULL DEFAULT 1,
                        isZipReady INTEGER NOT NULL DEFAULT 0, views INTEGER NOT NULL DEFAULT 0
                    );
                    CREATE TABLE File (
                        id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, name TEXT NOT NULL, size TEXT NOT NULL, shareId TEXT NOT NULL
                    );
                    """
                )
                conn.execute("INSERT INTO User (id, email, isAdmin) VALUES ('admin-1', 'admin@example.com', 1)")
                conn.execute(
                    "INSERT INTO Share (id, createdAt, name, description, creatorId, expiration, uploadLocked, isZipReady, views) "
                    "VALUES (?, 1000, 'Orange Hub 安卓 App v2.4.0', ?, 'admin-1', 0, 1, 0, 3)",
                    (share_id, f"Orange Hub 安卓客户端 v2.4.0 (versionCode=13, sha256={old_sha})"),
                )
                conn.execute(
                    "INSERT INTO File (id, createdAt, name, size, shareId) VALUES ('file-v240', 1000, 'OrangeHub-v2.4.0.apk', ?, ?)",
                    (str(len(old_apk_bytes)), share_id),
                )
                conn.commit()
            finally:
                conn.close()

            state_file = os.path.join(tmp, ".last-published-android.json")
            with open(state_file, "w", encoding="utf-8") as sf:
                json.dump(
                    {
                        "versionName": "2.4.0",
                        "versionCode": 13,
                        "sha256": old_sha,
                        "androidFingerprint": "tree-v240:scripts-v240",
                    },
                    sf,
                )

            # Without offset (vc=1 < 13) -> MUST reject as stale
            action_no_off, msg_no_off = self.mod.evaluate_release_eligibility(
                db_path=db_path,
                real_share_dir=os.path.realpath(share_dir),
                share_id=share_id,
                state_file=state_file,
                ver_name="0.1.0",
                ver_code=1,
                android_fingerprint="tree-v010:scripts-v010",
            )
            self.assertEqual(action_no_off, "reject")
            self.assertIn("Stale release rejected", msg_no_off)

            # With ANDROID_VERSION_CODE_OFFSET=13 -> v0.1.0 (vc=14 > 13) MUST be accepted!
            action_off13, msg_off13 = self.mod.evaluate_release_eligibility(
                db_path=db_path,
                real_share_dir=os.path.realpath(share_dir),
                share_id=share_id,
                state_file=state_file,
                ver_name="0.1.0",
                ver_code=14,
                android_fingerprint="tree-v010:scripts-v010",
            )
            self.assertEqual(action_off13, "publish", msg_off13)
            self.assertIn("13 -> 14", msg_off13)

    def test_detect_android_changes_reads_offset_from_keystore_env_without_leaking_secrets(self):
        bash_bin = self.ci_deploy.resolve_bash_bin()
        with tempfile.TemporaryDirectory() as tmp:
            build_dir = os.path.join(tmp, "android-build")
            os.makedirs(build_dir, exist_ok=True)
            baseline_file = os.path.join(build_dir, ".last-published-android.json")
            with open(baseline_file, "w", encoding="utf-8") as bf:
                json.dump(
                    {
                        "versionName": "2.4.0",
                        "versionCode": 13,
                        "androidTree": "old-tree",
                        "androidFingerprint": "old-tree:old-scripts",
                        "gitSha": "",
                    },
                    bf,
                )
            sentinel_secret = "DO_NOT_LEAK_DUMMY_PASS_999"
            with open(os.path.join(build_dir, ".keystore-v2.env"), "w", encoding="utf-8") as kf:
                kf.write(f"ANDROID_KEYSTORE_PASS={sentinel_secret}\n")
                kf.write("ANDROID_VERSION_CODE_OFFSET=13\n")

            detect_script = self.ci_deploy.normalize_path_for_bash(
                str(REPO_ROOT / "scripts" / "detect-android-changes.sh")
            )
            proc = subprocess.run(
                [
                    bash_bin,
                    detect_script,
                    "--mode",
                    "release",
                    "--baseline-file",
                    self.ci_deploy.normalize_path_for_bash(baseline_file),
                    "--repo",
                    self.ci_deploy.normalize_path_for_bash(str(REPO_ROOT)),
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertNotIn(sentinel_secret, proc.stdout)
            self.assertNotIn(sentinel_secret, proc.stderr)
            parsed = dict(line.split("=", 1) for line in proc.stdout.splitlines() if "=" in line)
            self.assertEqual(parsed.get("published_version_code"), "13")
            self.assertEqual(parsed.get("version_code_offset"), "13")
            self.assertEqual(parsed.get("version_code_override"), "")

            eff_code = self.ci_deploy.read_gradle_version_code(
                str(REPO_ROOT),
                offset_raw=parsed["version_code_offset"],
                override_raw=parsed["version_code_override"],
            )
            self.assertEqual(eff_code, GRADLE_BASE_VERSION_CODE + 13)

    def test_release_android_sh_rejects_invalid_local_offset_and_override(self):
        bash_bin = self.ci_deploy.resolve_bash_bin()
        rel_script = self.ci_deploy.normalize_path_for_bash(
            str(REPO_ROOT / "scripts" / "release-android.sh")
        )
        for bad_env in (
            {"ANDROID_VERSION_CODE_OFFSET": "-1"},
            {"ANDROID_VERSION_CODE_OFFSET": "notanint"},
            {"ANDROID_VERSION_CODE_OVERRIDE": "0"},
            {"ANDROID_VERSION_CODE_OVERRIDE": "-3"},
        ):
            env = dict(os.environ)
            env.pop("ANDROID_VERSION_CODE_OFFSET", None)
            env.pop("ANDROID_VERSION_CODE_OVERRIDE", None)
            env.update(bad_env)
            proc = subprocess.run(
                [bash_bin, rel_script, "dummy@127.0.0.1", "--dry-run"],
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertNotEqual(proc.returncode, 0, f"Expected failure for {bad_env}")
            self.assertIn("Invalid ANDROID_VERSION_CODE_", proc.stderr)

    def test_release_android_sh_allows_omitted_relay_url_and_preserves_linux_paths_on_git_bash(self):
        """Regression for ANDROID-01 (empty RELAY_URL) and ANDROID-02 (Windows Git Bash MSYS path mangling)."""
        bash_bin = self.ci_deploy.resolve_bash_bin()
        rel_script = self.ci_deploy.normalize_path_for_bash(
            str(REPO_ROOT / "scripts" / "release-android.sh")
        )
        with tempfile.TemporaryDirectory() as tmp:
            capture_path = os.path.join(tmp, "captured_args.txt")
            capture_posix = self.ci_deploy.normalize_path_for_bash(capture_path)

            env = dict(os.environ)
            env.pop("RELAY_URL", None)
            env.pop("ANDROID_VERSION_CODE_OFFSET", None)
            env.pop("ANDROID_VERSION_CODE_OVERRIDE", None)
            env["DEPLOY_DIR"] = "/opt/home-hub"

            proc = subprocess.run(
                [
                    bash_bin,
                    "-c",
                    f'ssh() {{ printf "%s\\n" "$@" > "{capture_posix}"; cat >/dev/null; return 0; }}; export -f ssh; bash "{rel_script}" dummy@127.0.0.1 --dry-run',
                ],
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr}\nstdout={proc.stdout}")
            with open(capture_path, "r", encoding="utf-8") as cf:
                ssh_args = cf.read()
            m_b64 = re.search(r"python3 -B - '([A-Za-z0-9+/=]+)'", ssh_args)
            self.assertIsNotNone(m_b64, f"Missing CONFIG_B64 in stub ssh args: {ssh_args!r}")
            cfg = json.loads(base64.b64decode(m_b64.group(1)).decode("utf-8"))
            self.assertEqual(cfg["relayUrl"], "")
            self.assertEqual(cfg["buildDir"], "/opt/home-hub/android-build")
            self.assertEqual(cfg["pingvinDb"], "/opt/home-hub/data/pingvin/data/pingvin-share.db")
            self.assertEqual(cfg["uploadsDir"], "/opt/home-hub/data/pingvin/data/uploads/shares")
            self.assertEqual(cfg["versionName"], GRADLE_VERSION_NAME)
            self.assertEqual(cfg["baseVersionCode"], GRADLE_BASE_VERSION_CODE)

    def test_detect_android_changes_schedules_offset_and_override_bumps_and_rejects_lower_code(self):
        """Regression for ANDROID-03: offset-only / override-only changes must schedule release; lower code must fail."""
        bash_bin = self.ci_deploy.resolve_bash_bin()
        detect_script = self.ci_deploy.normalize_path_for_bash(
            str(REPO_ROOT / "scripts" / "detect-android-changes.sh")
        )
        repo_norm = self.ci_deploy.normalize_path_for_bash(str(REPO_ROOT))
        with tempfile.TemporaryDirectory() as tmp:
            build_dir = os.path.join(tmp, "android-build")
            os.makedirs(build_dir, exist_ok=True)
            baseline_file = os.path.join(build_dir, ".last-published-android.json")
            baseline_norm = self.ci_deploy.normalize_path_for_bash(baseline_file)

            # Query current fingerprint via initial mode (no baseline file yet)
            r_init = subprocess.run(
                [bash_bin, detect_script, "--mode", "release", "--baseline-file", baseline_norm, "--repo", repo_norm],
                capture_output=True,
                text=True,
                check=True,
            )
            init_out = dict(line.split("=", 1) for line in r_init.stdout.splitlines() if "=" in line)
            cur_fp = init_out["android_fingerprint"]
            cur_tree = init_out["android_tree"]

            def run_case(pub_vc, ks_content, extra_env=None):
                with open(baseline_file, "w", encoding="utf-8") as bf:
                    json.dump(
                        {
                            "versionName": "2.4.0",
                            "versionCode": pub_vc,
                            "androidTree": cur_tree,
                            "androidFingerprint": cur_fp,
                            "gitSha": "",
                        },
                        bf,
                    )
                with open(os.path.join(build_dir, ".keystore-v2.env"), "w", encoding="utf-8") as kf:
                    kf.write(ks_content)
                env = dict(os.environ)
                env.pop("ANDROID_VERSION_CODE_OFFSET", None)
                env.pop("ANDROID_VERSION_CODE_OVERRIDE", None)
                if extra_env:
                    env.update(extra_env)
                p = subprocess.run(
                    [bash_bin, detect_script, "--mode", "release", "--baseline-file", baseline_norm, "--repo", repo_norm],
                    capture_output=True,
                    text=True,
                    env=env,
                )
                parsed = dict(line.split("=", 1) for line in p.stdout.splitlines() if "=" in line)
                return p, parsed

            offset_code = GRADLE_BASE_VERSION_CODE + 13
            # 1. Identical fingerprint AND identical effective code (base + 13 on both sides) -> android_changed=false
            p_eq, out_eq = run_case(offset_code, "ANDROID_VERSION_CODE_OFFSET=13\n")
            self.assertEqual(p_eq.returncode, 0, p_eq.stderr)
            self.assertEqual(out_eq.get("android_changed"), "false")
            self.assertEqual(out_eq.get("effective_version_code"), str(offset_code))

            # 2. Identical fingerprint, offset-only bump (published 13 -> candidate base + 13) -> android_changed=true
            p_off, out_off = run_case(13, "ANDROID_VERSION_CODE_OFFSET=13\n")
            self.assertEqual(p_off.returncode, 0, p_off.stderr)
            self.assertEqual(out_off.get("android_changed"), "true")
            self.assertEqual(out_off.get("effective_version_code"), str(offset_code))

            # 3. Identical fingerprint, override-only bump (published base + 13 -> candidate 20) -> android_changed=true
            p_ovr, out_ovr = run_case(offset_code, "ANDROID_VERSION_CODE_OFFSET=13\n", {"ANDROID_VERSION_CODE_OVERRIDE": "20"})
            self.assertEqual(p_ovr.returncode, 0, p_ovr.stderr)
            self.assertEqual(out_ovr.get("android_changed"), "true")
            self.assertEqual(out_ovr.get("effective_version_code"), "20")

            # 4. Lower candidate code (published 13, offset=0 -> candidate 1 < 13) -> MUST fail fast
            p_low, _ = run_case(13, "ANDROID_VERSION_CODE_OFFSET=0\n")
            self.assertNotEqual(p_low.returncode, 0)
            self.assertIn("lower than published baseline", p_low.stderr)

    def test_release_android_remote_pipeline_passes_resolved_offset_to_builder_and_upgrades_vc13_to_vc14(self):
        """Regression for ANDROID-04: execute the real REMOTE_PY body from release-android.sh in isolation."""
        rel_src = (REPO_ROOT / "scripts" / "release-android.sh").read_text(encoding="utf-8")
        m_remote = re.search(r"<< 'REMOTE_PY'\r?\n(.*?)\r?\nREMOTE_PY\r?$", rel_src, re.DOTALL | re.MULTILINE)
        self.assertIsNotNone(m_remote, "Failed to extract REMOTE_PY from scripts/release-android.sh")
        remote_py_code = m_remote.group(1)

        cert_pin = "ab" * 32
        cert_colon = ":".join(["AB"] * 32)
        gradle_text = (REPO_ROOT / "android" / "app" / "build.gradle.kts").read_text(encoding="utf-8")
        default_vn, base_vc = self.mod.parse_gradle_version_defaults(gradle_text)

        def run_remote_scenario(*, ks_offset="", ks_override="", local_offset="", local_override="", compile_only=False, inject_bad_apk_vc=None):
            with tempfile.TemporaryDirectory() as tmp:
                build_dir = os.path.join(tmp, "android-build")
                staging_root = os.path.join(build_dir, "staging")
                staging_dir = os.path.join(staging_root, "release-test")
                out_dir = os.path.join(build_dir, "out")
                os.makedirs(staging_dir, exist_ok=True)
                os.makedirs(out_dir, exist_ok=True)
                shutil.copyfile(REPO_ROOT / "scripts" / "android-publish-helper.py", os.path.join(staging_dir, ".publish-helper.py"))

                # Keystore fixture + env
                with open(os.path.join(build_dir, "release.jks"), "wb") as jf:
                    jf.write(b"fake-jks")
                ks_lines = [
                    "ANDROID_KEYSTORE_FILE=release.jks",
                    "ANDROID_APPLICATION_ID=org.orangehub.app",
                    f"ANDROID_EXPECTED_CERT_SHA256={cert_pin}",
                    "HUB_BASE_HOST=hub.example.test",
                    "ANDROID_APP_SHARE_ID=orange-hub-android",
                ]
                if ks_offset != "":
                    ks_lines.append(f"ANDROID_VERSION_CODE_OFFSET={ks_offset}")
                if ks_override != "":
                    ks_lines.append(f"ANDROID_VERSION_CODE_OVERRIDE={ks_override}")
                with open(os.path.join(build_dir, ".keystore-v2.env"), "w", encoding="utf-8") as kf:
                    kf.write("\n".join(ks_lines) + "\n")

                # Seed live Pingvin DB + baseline with v2.4.0 (vc=13)
                db_path = os.path.join(tmp, "pingvin-share.db")
                uploads_dir = os.path.join(tmp, "uploads")
                share_dir = os.path.join(uploads_dir, "orange-hub-android")
                os.makedirs(share_dir, exist_ok=True)
                old_apk = b"old-v240-apk"
                old_sha = hashlib.sha256(old_apk).hexdigest()
                with open(os.path.join(share_dir, "file-v240"), "wb") as of:
                    of.write(old_apk)
                conn = sqlite3.connect(db_path)
                try:
                    conn.executescript(
                        """
                        PRAGMA journal_mode = WAL;
                        CREATE TABLE User (id TEXT PRIMARY KEY, email TEXT NOT NULL, isAdmin INTEGER NOT NULL DEFAULT 0);
                        CREATE TABLE Share (
                            id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, name TEXT, description TEXT,
                            creatorId TEXT NOT NULL, expiration INTEGER NOT NULL, uploadLocked INTEGER NOT NULL DEFAULT 1,
                            isZipReady INTEGER NOT NULL DEFAULT 0, views INTEGER NOT NULL DEFAULT 0
                        );
                        CREATE TABLE File (
                            id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, name TEXT NOT NULL, size TEXT NOT NULL, shareId TEXT NOT NULL
                        );
                        """
                    )
                    conn.execute("INSERT INTO User (id, email, isAdmin) VALUES ('admin-1', 'admin@example.com', 1)")
                    conn.execute(
                        "INSERT INTO Share (id, createdAt, name, description, creatorId, expiration, uploadLocked, isZipReady, views) "
                        "VALUES ('orange-hub-android', 1000, 'Orange Hub v2.4.0', ?, 'admin-1', 0, 1, 0, 3)",
                        (f"Orange Hub v2.4.0 (versionCode=13, sha256={old_sha})",),
                    )
                    conn.execute(
                        "INSERT INTO File (id, createdAt, name, size, shareId) VALUES ('file-v240', 1000, 'OrangeHub-v2.4.0.apk', ?, 'orange-hub-android')",
                        (str(len(old_apk)),),
                    )
                    conn.commit()
                finally:
                    conn.close()
                with open(os.path.join(build_dir, ".last-published-android.json"), "w", encoding="utf-8") as sf:
                    json.dump(
                        {
                            "versionName": "2.4.0",
                            "versionCode": 13,
                            "sha256": old_sha,
                            "androidTree": "tree-v240",
                            "androidFingerprint": "tree-v240:scripts-v240",
                        },
                        sf,
                    )

                cfg = {
                    "buildDir": build_dir,
                    "builderImage": "orangehub-android-builder:test",
                    "pingvinDb": db_path,
                    "uploadsDir": uploads_dir,
                    "shareId": "orange-hub-android",
                    "relayUrl": "",  # Omitted intentionally to verify HUB_BASE_HOST fallback
                    "versionName": default_vn,
                    "baseVersionCode": base_vc,
                    "versionCodeOffset": local_offset,
                    "versionCodeOverride": local_override,
                    "compileOnly": compile_only,
                    "androidTree": "tree-v010",
                    "releaseScriptsHash": "scripts-v010",
                    "androidFingerprint": "tree-v010:scripts-v010",
                    "gitSha": "1111111111111111111111111111111111111111",
                    "verifierUserId": "",
                    "injectVerifyFailure": False,
                    "deployLockPath": "",
                    "deployLockToken": "",
                }
                cfg_b64 = base64.b64encode(json.dumps(cfg).encode("utf-8")).decode("ascii")
                stg_b64 = base64.b64encode(staging_dir.encode("utf-8")).decode("ascii")

                recorded = {"build_cmd": None, "pub_cfg": None, "elig_stdout": ""}
                real_run = subprocess.run

                class _FakeFcntl:
                    LOCK_EX = 2
                    LOCK_NB = 4
                    LOCK_UN = 8
                    @staticmethod
                    def flock(fd, op):
                        return None

                def fake_check_output(cmd, **kwargs):
                    if cmd[:2] == ["sudo", "docker"]:
                        joined = " ".join(cmd)
                        if "keytool -list" in joined:
                            return f"SHA256: {cert_colon}\n"
                        if "apksigner" in joined:
                            return f"Signer #1 certificate SHA-256 digest: {cert_pin}\n"
                        if "aapt2" in joined:
                            bc = recorded["build_cmd"] or []
                            b_off = "0"
                            b_ovr = ""
                            for idx, tok in enumerate(bc):
                                if tok == "-e" and idx + 1 < len(bc):
                                    kv = bc[idx + 1]
                                    if kv.startswith("ANDROID_VERSION_CODE_OFFSET="):
                                        b_off = kv.split("=", 1)[1]
                                    elif kv.startswith("ANDROID_VERSION_CODE_OVERRIDE="):
                                        b_ovr = kv.split("=", 1)[1]
                            vc_built, _, _ = self.mod.resolve_effective_version_code(
                                base_vc, offset_raw=b_off, override_raw=b_ovr
                            )
                            if inject_bad_apk_vc is not None:
                                vc_built = inject_bad_apk_vc
                            return f"package: name='org.orangehub.app' versionCode='{vc_built}' versionName='{default_vn}'\n"
                    raise AssertionError(f"Unexpected check_output: {cmd}")

                def fake_run(cmd, **kwargs):
                    if cmd[:2] == ["sudo", "docker"]:
                        recorded["build_cmd"] = list(cmd)
                        apk_path = os.path.join(staging_dir, "app", "build", "outputs", "apk", "release", "app-release.apk")
                        os.makedirs(os.path.dirname(apk_path), exist_ok=True)
                        with open(apk_path, "wb") as af:
                            af.write(b"signed-release-apk-bytes")
                        return subprocess.CompletedProcess(cmd, 0)
                    if cmd[0] == "python3" and "--check-eligibility-only" in cmd:
                        # Run real android-publish-helper.py eligibility check against real SQLite DB
                        res = real_run([sys.executable] + cmd[1:], **kwargs)
                        recorded["elig_stdout"] = res.stdout or ""
                        return res
                    if cmd[0] == "python3" and "--config-b64" in cmd:
                        b64_idx = cmd.index("--config-b64") + 1
                        recorded["pub_cfg"] = json.loads(base64.b64decode(cmd[b64_idx]).decode("utf-8"))
                        return subprocess.CompletedProcess(cmd, 0)
                    raise AssertionError(f"Unexpected subprocess.run: {cmd}")

                saved_fcntl = sys.modules.get("fcntl")
                saved_argv = list(sys.argv)
                saved_run = subprocess.run
                saved_co = subprocess.check_output
                try:
                    sys.modules["fcntl"] = _FakeFcntl
                    sys.argv = ["remote_py", cfg_b64, stg_b64]
                    subprocess.run = fake_run
                    subprocess.check_output = fake_check_output
                    ns = {"__name__": "__main__"}
                    try:
                        exec(compile(remote_py_code, "release-android.sh:REMOTE_PY", "exec"), ns)
                    except SystemExit as se:
                        if se.code not in (0, None):
                            raise
                finally:
                    sys.argv = saved_argv
                    subprocess.run = saved_run
                    subprocess.check_output = saved_co
                    if saved_fcntl is None:
                        sys.modules.pop("fcntl", None)
                    else:
                        sys.modules["fcntl"] = saved_fcntl
                return recorded

        # 1. Private seamless upgrade: .keystore-v2.env has ANDROID_VERSION_CODE_OFFSET=13 -> vc=14 over live vc=13
        rec_upgrade = run_remote_scenario(ks_offset="13")
        self.assertIn("ELIGIBILITY_OUTCOME=publish", rec_upgrade["elig_stdout"])
        self.assertIn("ANDROID_VERSION_CODE_OFFSET=13", rec_upgrade["build_cmd"])
        self.assertFalse(any("ANDROID_VERSION_CODE_OVERRIDE=" in a for a in rec_upgrade["build_cmd"]))
        self.assertIsNotNone(rec_upgrade["pub_cfg"])
        self.assertEqual(rec_upgrade["pub_cfg"]["versionName"], GRADLE_VERSION_NAME)
        self.assertEqual(rec_upgrade["pub_cfg"]["versionCode"], GRADLE_BASE_VERSION_CODE + 13)
        self.assertEqual(rec_upgrade["pub_cfg"]["relayUrl"], "https://hub.example.test")

        # 2. Public default build (offset unset -> vc=1, compile-only)
        rec_pub = run_remote_scenario(compile_only=True)
        self.assertIn("ANDROID_VERSION_CODE_OFFSET=0", rec_pub["build_cmd"])
        self.assertFalse(any("ANDROID_VERSION_CODE_OVERRIDE=" in a for a in rec_pub["build_cmd"]))

        # 3. Override precedence (offset=13 + override=25 -> vc=25)
        rec_ovr = run_remote_scenario(ks_offset="13", local_override="25")
        self.assertIn("ANDROID_VERSION_CODE_OVERRIDE=25", rec_ovr["build_cmd"])
        self.assertEqual(rec_ovr["pub_cfg"]["versionCode"], 25)

        # 4. APK metadata mismatch (wrong vc=1 when offset=13 expects 14) -> MUST fail
        with self.assertRaises(SystemExit) as ctx:
            run_remote_scenario(ks_offset="13", inject_bad_apk_vc=1)
        self.assertIn("APK metadata mismatch", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
