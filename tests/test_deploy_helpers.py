#!/usr/bin/env python3
"""Unit tests for scripts/deploy_helpers.py and Pingvin SHA-256 manifest integrity."""
import base64
import importlib.util
from contextlib import ExitStack, closing
from types import SimpleNamespace
import json
import os
import re
import shlex
import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock
import subprocess
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_module(rel_path: str, name: str):
    spec = importlib.util.spec_from_file_location(name, os.path.join(REPO_ROOT, rel_path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def build_valid_caddy_json(
    app_domain="hub.example.test",
    photos_domain="photos.example.test",
    enable_immich=False,
    enable_artifact=False,
    artifact_upstream="artifact-host:4100",
    private_host="",
    private_upstream="",
):
    site_routes = [
        {
            "match": [{"path": ["/share/*/edit"]}],
            "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": "pingvin-share:3000"}]}],
        },
        {
            "match": [{"path": ["/api/family/notifications/stream"]}],
            "handle": [
                {
                    "handler": "reverse_proxy",
                    "flush_interval": -1,
                    "upstreams": [{"dial": "family-hub:3100"}],
                }
            ],
        },
        {
            "match": [{"path": ["/", "/api/family", "/api/family/*"]}],
            "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": "family-hub:3100"}]}],
        },
        {
            "match": [{"path_regexp": {"pattern": "(?i)^/+api/+shares(/|$)"}}],
            "handle": [
                {
                    "handler": "subroute",
                    "routes": [
                        {
                            "handle": [
                                {
                                    "handler": "reverse_proxy",
                                    "rewrite": {"method": "GET", "uri": "/_auth/api"},
                                    "upstreams": [{"dial": "family-hub:3100"}],
                                    "handle_response": [{"routes": []}],
                                },
                                {"handler": "reverse_proxy", "upstreams": [{"dial": "pingvin-share:3000"}]},
                            ]
                        }
                    ],
                }
            ],
        },
    ]
    if enable_artifact:
        site_routes.extend(
            [
                {
                    "match": [{"path_regexp": {"pattern": "(?i)^/+a(/|$)"}}],
                    "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": artifact_upstream}]}],
                },
                {
                    "match": [{"path": ["/api/artifact-host", "/api/artifact-host/*"]}],
                    "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": artifact_upstream}]}],
                },
            ]
        )
    site_routes.extend(
        [
            {
                "match": [{"path_regexp": {"pattern": "(?i)^/+a(/|$)"}}],
                "handle": [{"handler": "static_response", "status_code": "404"}],
            },
            {
                "match": [{"path": ["/api/artifact-host", "/api/artifact-host/*"]}],
                "handle": [{"handler": "static_response", "status_code": "404"}],
            },
            {
                "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": "pingvin-share:3000"}]}],
            },
        ]
    )

    server_routes = [
        {
            "match": [{"host": [app_domain]}],
            "handle": [{"handler": "subroute", "routes": site_routes}],
        }
    ]
    if enable_immich:
        server_routes.append(
            {
                "match": [{"host": [photos_domain]}],
                "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": "immich-server:2283"}]}],
            }
        )
    if private_host and private_upstream:
        server_routes.append(
            {
                "match": [{"host": [private_host]}],
                "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": private_upstream}]}],
            }
        )
    return json.dumps({"apps": {"http": {"servers": {"srv0": {"routes": server_routes}}}}})


class DeployHelpersTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dh = load_module("scripts/deploy_helpers.py", "deploy_helpers")
        cls.apply_mod = load_module("patches/pingvin/apply.py", "pingvin_apply")

    def test_parse_shipped_env_example_with_unquoted_multiword_values(self):
        env_map = self.dh.parse_compose_env_file(os.path.join(REPO_ROOT, ".env.example"))
        self.assertEqual(env_map["APP_NAME"], "Mikan Hub")
        self.assertEqual(env_map["APP_DESCRIPTION"], "Private file sharing, hosted pages, and cloud photo hub")
        self.assertEqual(env_map["APP_DOMAIN"], "hub.example.com")
        self.assertEqual(env_map["ENABLE_IMMICH"], "false")
        self.assertEqual(env_map["ENABLE_ARTIFACT_HOST"], "false")

        # Also test sanitized private-shape env with export prefix and quotes
        parsed = self.dh.parse_compose_env_text(
            'APP_DOMAIN=hub.example.test\n'
            'APP_NAME=Mikan Hub\n'
            'export ACME_EMAIL="admin@example.test"\n'
            "CADDY_EXTRA_REQUIRED_TOKENS='tok-a,tok-b'\n"
        )
        self.assertEqual(parsed["APP_NAME"], "Mikan Hub")
        self.assertEqual(parsed["ACME_EMAIL"], "admin@example.test")
        self.assertEqual(parsed["CADDY_EXTRA_REQUIRED_TOKENS"], "tok-a,tok-b")

    def test_managed_caddy_fragment_parity(self):
        with tempfile.TemporaryDirectory() as td:
            os.makedirs(os.path.join(td, "caddy-conf.d"))
            os.makedirs(os.path.join(td, "caddy-site-addons"))
            # Unrelated private fragment must always be allowed
            with open(os.path.join(td, "caddy-conf.d", "private-relay.caddy"), "w", encoding="utf-8") as f:
                f.write("# private\n")

            base_env = {
                "APP_DOMAIN": "hub.example.test",
                "ACME_EMAIL": "admin@example.test",
                "ENABLE_IMMICH": "false",
                "ENABLE_ARTIFACT_HOST": "false",
            }
            self.dh.check_managed_caddy_fragments(td, base_env)

            # Stale disabled artifact-host.caddy MUST be rejected
            art_frag = os.path.join(td, "caddy-site-addons", "artifact-host.caddy")
            with open(art_frag, "w", encoding="utf-8") as f:
                f.write("# stale\n")
            with self.assertRaises(ValueError):
                self.dh.check_managed_caddy_fragments(td, base_env)

            # Matching ENABLE_ARTIFACT_HOST=true passes
            self.dh.check_managed_caddy_fragments(td, {**base_env, "ENABLE_ARTIFACT_HOST": "true"})
            os.remove(art_frag)

            # Missing required artifact-host.caddy when enabled MUST fail
            with self.assertRaises(ValueError):
                self.dh.check_managed_caddy_fragments(td, {**base_env, "ENABLE_ARTIFACT_HOST": "true"})

            # Stale disabled immich.caddy MUST fail
            imm_frag = os.path.join(td, "caddy-conf.d", "immich.caddy")
            with open(imm_frag, "w", encoding="utf-8") as f:
                f.write("# stale\n")
            with self.assertRaises(ValueError):
                self.dh.check_managed_caddy_fragments(td, base_env)

    def test_structured_caddy_route_verification_rejects_misbound_paths_and_missing_auth(self):
        env_core = {
            "APP_DOMAIN": "hub.example.test",
            "ACME_EMAIL": "admin@example.test",
            "ENABLE_IMMICH": "false",
            "ENABLE_ARTIFACT_HOST": "false",
        }
        # Valid core config passes
        self.dh.verify_caddy_live_routes(build_valid_caddy_json(), env_core)

        # Valid enabled Immich + Artifact + private manifest passes
        with tempfile.TemporaryDirectory() as td:
            priv_p = os.path.join(td, "priv.json")
            with open(priv_p, "w", encoding="utf-8") as f:
                json.dump({"routes": [{"id": "priv-1", "host": "priv.example.test", "upstream": "priv-svc:8787"}]}, f)
            env_full = {
                **env_core,
                "ENABLE_IMMICH": "true",
                "PHOTOS_DOMAIN": "photos.example.test",
                "ENABLE_ARTIFACT_HOST": "true",
                "ARTIFACT_HOST_UPSTREAM": "artifact-host:4100",
                "CADDY_PRIVATE_ROUTES_FILE": priv_p,
            }
            self.dh.verify_caddy_live_routes(
                build_valid_caddy_json(
                    enable_immich=True,
                    enable_artifact=True,
                    private_host="priv.example.test",
                    private_upstream="priv-svc:8787",
                ),
                env_full,
            )

            # Missing configured private manifest MUST fail closed!
            with self.assertRaises(ValueError):
                self.dh.verify_caddy_live_routes(
                    build_valid_caddy_json(),
                    {**env_core, "CADDY_PRIVATE_ROUTES_FILE": os.path.join(td, "does-not-exist.json")},
                )

        # Unrelated-path spoof containing both upstreams MUST be rejected (not fooled by host-only membership!)
        spoof_json = json.dumps(
            {
                "apps": {
                    "http": {
                        "servers": {
                            "srv0": {
                                "routes": [
                                    {
                                        "match": [{"host": ["hub.example.test"], "path": ["/unrelated-a"]}],
                                        "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": "family-hub:3100"}]}],
                                    },
                                    {
                                        "match": [{"host": ["hub.example.test"], "path": ["/unrelated-b"]}],
                                        "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": "pingvin-share:3000"}]}],
                                    },
                                ]
                            }
                        }
                    }
                }
            }
        )
        with self.assertRaises(ValueError):
            self.dh.verify_caddy_live_routes(spoof_json, env_core)

        # Missing forward_auth on /api/shares MUST be rejected!
        bad_auth_cfg = json.loads(build_valid_caddy_json())
        site_routes = bad_auth_cfg["apps"]["http"]["servers"]["srv0"]["routes"][0]["handle"][0]["routes"]
        site_routes[3]["handle"] = [{"handler": "reverse_proxy", "upstreams": [{"dial": "pingvin-share:3000"}]}]
        with self.assertRaises(ValueError):
            self.dh.verify_caddy_live_routes(json.dumps(bad_auth_cfg), env_core)

        # Enabled Artifact flag against disabled routes MUST fail!
        with self.assertRaises(ValueError):
            self.dh.verify_caddy_live_routes(build_valid_caddy_json(enable_artifact=False), {**env_core, "ENABLE_ARTIFACT_HOST": "true"})

        # Disabled Artifact flag against active proxy route MUST fail!
        with self.assertRaises(ValueError):
            self.dh.verify_caddy_live_routes(build_valid_caddy_json(enable_artifact=True), env_core)

    def test_caddy_recreate_requirement_blocks_unauthorized_drift(self):
        with tempfile.TemporaryDirectory() as td:
            canon = os.path.realpath(td).rstrip("/")
            env_map = {
                "APP_DOMAIN": "hub.example.test",
                "ACME_EMAIL": "admin@example.test",
                "PHOTOS_DOMAIN": "photos.example.test",
                "ARTIFACT_HOST_UPSTREAM": "artifact-host:4100",
            }
            matching_inspect = {
                "Mounts": [
                    {"Destination": "/etc/caddy/Caddyfile", "Source": f"{canon}/Caddyfile"},
                    {"Destination": "/etc/caddy/conf.d", "Source": f"{canon}/caddy-conf.d"},
                    {"Destination": "/etc/caddy/site-addons", "Source": f"{canon}/caddy-site-addons"},
                ],
                "Config": {
                    "Env": [
                        "APP_DOMAIN=hub.example.test",
                        "ACME_EMAIL=admin@example.test",
                        "PHOTOS_DOMAIN=photos.example.test",
                        "ARTIFACT_HOST_UPSTREAM=artifact-host:4100",
                    ]
                },
            }
            res = self.dh.evaluate_caddy_recreate_requirement(matching_inspect, env_map, td, allow_recreate=False)
            self.assertFalse(res["needRecreate"])

            # Missing mount WITHOUT --recreate-caddy MUST fail closed
            missing_mount = {"Mounts": matching_inspect["Mounts"][:1], "Config": matching_inspect["Config"]}
            with self.assertRaises(ValueError):
                self.dh.evaluate_caddy_recreate_requirement(missing_mount, env_map, td, allow_recreate=False)

            # Env drift WITHOUT --recreate-caddy MUST fail closed
            stale_env = {
                "Mounts": matching_inspect["Mounts"],
                "Config": {"Env": ["APP_DOMAIN=old.example.test", "ACME_EMAIL=admin@example.test"]},
            }
            with self.assertRaises(ValueError):
                self.dh.evaluate_caddy_recreate_requirement(stale_env, env_map, td, allow_recreate=False)

            # With explicit --recreate-caddy authorization, drift succeeds and schedules recreate
            res_auth = self.dh.evaluate_caddy_recreate_requirement(stale_env, env_map, td, allow_recreate=True)
            self.assertTrue(res_auth["needRecreate"])

    def test_pingvin_expected_upstream_sha256_manifest_format_and_rejection(self):
        self.assertEqual(len(self.apply_mod.EXPECTED_UPSTREAM_SHA256), 14)
        backend = self.apply_mod.BACKEND
        # Hardened OAuth state cookies patch these two upstream files (Pingvin Share 1.13.0 digests).
        self.assertEqual(
            self.apply_mod.EXPECTED_UPSTREAM_SHA256[f"{backend}/oauth/guard/oauth.guard.js"],
            "78d229d39df95f767cf9fc130054a3d427199e0ffe9222da227182bff435dc13",
        )
        self.assertEqual(
            self.apply_mod.EXPECTED_UPSTREAM_SHA256[f"{backend}/oauth/filter/oauthException.filter.js"],
            "dba2234722a214749f2cfe3fcf08ad9d8ccb50465d200a6e27ccc720e08eb3d7",
        )
        for p, digest in self.apply_mod.EXPECTED_UPSTREAM_SHA256.items():
            self.assertRegex(digest, r"^[0-9a-f]{64}$", f"Invalid SHA-256 length/format for {p}")


class DeployStorageTest(unittest.TestCase):
    def setUp(self):
        self.storage = load_module('scripts/deploy_storage.py', 'deploy_storage')
        self.ci = load_module('scripts/ci-deploy-to-vm.py', 'ci_deploy')
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.source = self.root / 'data/family-hub/family-hub.db'
        self.folder = self.root / '.backups/sqlite'
        self.source.parent.mkdir(parents=True)
        self.fence = mock.Mock()
        self.sync = mock.Mock()
        self.gib = self.storage.GIB
        usage = mock.patch.object(shutil, 'disk_usage', return_value=(10*self.gib, 0, 6*self.gib))
        self.usage = usage.start()
        self.addCleanup(usage.stop)

    def backup(self):
        self.storage.backup_sqlite(self.root, self.fence, self.sync)

    def test_live_wal_atomic_backup_and_rotation(self):
        self.folder.mkdir(parents=True)
        unrelated = self.folder / 'family-hub-manual.db'
        unrelated.write_bytes(b'keep')
        with closing(sqlite3.connect(self.source)) as live:
            live.execute('PRAGMA journal_mode=WAL')
            live.execute('CREATE TABLE app_kv(k PRIMARY KEY, v)')
            for i in range(7):
                live.execute('INSERT OR REPLACE INTO app_kv VALUES (1, ?)', (i,))
                live.commit()
                live.execute('INSERT INTO app_kv VALUES (2, 42)')
                with mock.patch.object(self.storage.time, 'time_ns', return_value=i):
                    self.backup()
                live.rollback()
                snapshot = self.folder / f'family-hub-{i:020d}.db'
                with closing(sqlite3.connect(snapshot.as_uri() + '?mode=ro&immutable=1', uri=True)) as check:
                    self.assertEqual(check.execute('SELECT * FROM app_kv').fetchall(), [(1, i)])
                if os.name != 'nt':
                    self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
                    self.assertEqual(self.folder.stat().st_mode & 0o777, 0o700)
        expected = {unrelated, *(self.folder / f'family-hub-{i:020d}.db' for i in range(2, 7))}
        self.assertEqual(set(self.folder.iterdir()), expected)
        self.assertEqual(unrelated.read_bytes(), b'keep')
        with mock.patch.object(os, 'replace', side_effect=OSError('disk full')) as rename:
            with self.assertRaises(OSError):
                self.backup()
            self.assertEqual(rename.call_args.args[0].parent.parent, self.folder)
        self.assertEqual(set(self.folder.iterdir()), expected, 'no partial file or premature rotation')
        self.source.write_bytes(b'not SQLite')
        with self.assertRaises(sqlite3.DatabaseError):
            self.backup()
        self.assertEqual(set(self.folder.iterdir()), expected)

    def test_missing_database_only_allowed_on_confirmed_first_install(self):
        with mock.patch.object(self.storage, 'docker', return_value='') as docker:
            self.backup()
            docker.return_value = 'home-family-hub'
            with self.assertRaisesRegex(RuntimeError, 'Missing'):
                self.backup()
            docker.return_value = ''
            (self.root / '.last-deployed-commit.json').write_text('{}')
            with self.assertRaisesRegex(RuntimeError, 'Missing'):
                self.backup()
        self.assertFalse(self.source.exists())
        self.assertFalse(self.folder.exists())

    def test_backup_reserve_and_lock_loss_never_publish(self):
        with closing(sqlite3.connect(self.source)) as live:
            live.execute('CREATE TABLE app_kv(k,v)')
        self.usage.return_value = (10*self.gib, 0, 2*self.gib)
        with self.assertRaisesRegex(RuntimeError, 'insufficient space'):
            self.backup()
        self.usage.return_value = (10*self.gib, 0, 4*self.gib)
        self.fence.side_effect = [None, SystemExit('lost')]
        with self.assertRaises(SystemExit):
            self.backup()
        self.assertEqual(list(self.folder.iterdir()), [])

    def test_preflight_uses_both_limits_rechecks_and_blocks_staging(self):
        s, g = self.storage, self.gib
        good = (20*g, 0, 3*g)
        for low in [(20*g, 0, 3*g-1), (10*g, 0, 2*g-1)]:
            with mock.patch.object(s, 'clean') as clean, mock.patch.object(s, 'backup_sqlite') as backup:
                self.usage.side_effect = [low, low]
                with self.assertRaisesRegex(RuntimeError, 'Root disk'):
                    s.preflight(self.root, self.fence, self.sync)
                clean.assert_called_once()
                backup.assert_not_called()
                self.usage.side_effect = [low, good, good]
                s.preflight(self.root, self.fence, self.sync)
                self.assertEqual(clean.call_count, 2)
                backup.assert_called_once()
                self.usage.side_effect = [good, low]
                with self.assertRaisesRegex(RuntimeError, 'after SQLite'):
                    s.preflight(self.root, self.fence, self.sync)
                self.assertEqual(clean.call_count, 2)
        lock = SimpleNamespace(lock_path='fixture', token='fixture', assert_locked=mock.Mock())
        with mock.patch.object(subprocess, 'run', return_value=SimpleNamespace(returncode=1)) as run, \
                mock.patch.object(self.ci, 'stream_tar_fenced_remote') as stage:
            with self.assertRaisesRegex(RuntimeError, 'storage guard'):
                self.ci.sync_and_rollout_remote(REPO_ROOT, 'fixture', [], 'test', lock_ctx=lock, pending={'rolloutId':'unit'})
            self.assertIn('preflight(root, fence, _fsync_dir)', json.loads(run.call_args.kwargs['input'])['script'])
            self.assertLess(len(' '.join(run.call_args.args[0])), 1000)
            stage.assert_not_called()

    def test_limited_cleanup_preserves_in_use_tagged_foreign_and_rollback_images(self):
        s = self.storage
        ids = ['sha256:' + c*64 for c in 'abcdef012']
        live, stopped, previous, pending, tagged, immich, relay, other, old = ids
        (self.root / s.PREVIOUS).write_text(json.dumps(dict(hubImageId=previous, pingvinImageId='')))
        snap = self.root / '.deploy-rollback-unit'
        snap.mkdir()
        (snap / 'prev-images.json').write_text(json.dumps(dict(hubImageId='', pingvinImageId=pending)))
        def docker(cmd, **kw):
            self.assertEqual(cmd[:2], ['sudo', 'docker'])
            self.assertNotIn('-a', cmd)
            self.assertNotIn('system', cmd)
            self.assertTrue(kw['capture_output'])
            labels = {'com.docker.compose.project': 'test', 'com.docker.compose.project.working_dir': str(self.root)}
            if cmd[2] == 'ps':
                self.assertIn('--all', cmd)
                out = 'running\nstopped'
            elif cmd[2] == 'inspect':
                out = json.dumps(labels) if cmd[-1] == 'home-family-hub' else live + '\n' + stopped
            elif cmd[2:4] == ['image', 'ls']:
                self.assertIn('dangling=true', cmd)
                out = '\n'.join(ids)
            elif cmd[2:4] == ['image', 'inspect']:
                labels['com.docker.compose.service'] = {immich:'immich-server', relay:'eureka-relay'}.get(cmd[-1], 'family-hub')
                if cmd[-1] == other:
                    labels['com.docker.compose.project'] = 'other'
                out = json.dumps([['keep:local'] if cmd[-1] == tagged else [], [], labels])
            else:
                self.assertIn(cmd[2:], [['image', 'rm', '--no-prune', old],
                                       ['builder', 'prune', '--force', '--filter', 'until=168h']])
                out = ''
            return SimpleNamespace(stdout=out)
        with mock.patch.object(subprocess, 'run', side_effect=docker) as run:
            s.clean(self.root, self.fence)
            mutations = [c.args[0][2:] for c in run.call_args_list if 'prune' in c.args[0] or 'rm' in c.args[0]]
            self.assertEqual(mutations, [['image', 'rm', '--no-prune', old],
                                         ['builder', 'prune', '--force', '--filter', 'until=168h']])
            self.fence.side_effect = SystemExit('lost')
            run.reset_mock()
            with self.assertRaises(SystemExit):
                s.clean(self.root, self.fence)
            self.assertFalse(any('rm' in c.args[0] or 'prune' in c.args[0] for c in run.call_args_list))

    def test_cleanup_requires_both_verified_records_and_retains_previous_ids(self):
        s = self.storage
        backup = self.root / '.deploy-rollback-unit'
        backup.mkdir()
        ids = dict(hubImageId='sha256:' + 'a'*64, pingvinImageId='')
        # A snapshot written before rollback tags: settlement has nothing to pin or remove.
        legacy = dict(ids, hubImageTag='hub:local', pingvinImageTag='')
        (backup / 'prev-images.json').write_text(json.dumps(legacy))
        verified = dict(deployState='verified', gitSha='a'*40, rolloutId='unit')
        (self.root / '.last-verified-commit.json').write_text(json.dumps(verified))
        state = self.root / '.last-deployed-commit.json'
        pet = load_module('scripts/pet_runtime.py', 'pet_runtime')
        with mock.patch.object(s, 'clean') as clean, mock.patch.dict(sys.modules, pet_runtime=pet),                 mock.patch('builtins.print'):
            for bad in [dict(deployState='pending'), dict(gitSha='b'*40), dict(rolloutId='other')]:
                state.write_text(json.dumps({**verified, **bad}))
                with self.assertRaisesRegex(RuntimeError, 'matching verified'):
                    s.cleanup_verified(self.root, 'unit', 'a'*40, self.fence, self.sync)
                self.assertTrue(backup.exists())
                clean.assert_not_called()
            state.write_text(json.dumps(verified))
            live = 'sha256:' + 'b'*64
            slots = dict(keptTags={}, retireTags=[])  # a legacy snapshot has no rollback tags to keep
            with mock.patch.object(pet, 'container_image', return_value=live):
                s.cleanup_verified(self.root, 'unit', 'a'*40, self.fence, self.sync)
            self.assertFalse(backup.exists())
            self.assertEqual(json.loads((self.root / s.PREVIOUS).read_bytes()), dict(ids, **slots))
            clean.assert_called_once()
            self.sync.assert_called_with(self.root)
            backup.mkdir()
            (backup / 'prev-images.json').write_text(json.dumps(dict(legacy, hubImageId=live)))
            with mock.patch.object(pet, 'container_image', return_value=live):
                s.cleanup_verified(self.root, 'unit', 'a'*40, self.fence, self.sync)
            self.assertEqual(json.loads((self.root / s.PREVIOUS).read_bytes()), dict(ids, **slots),
                             'config-only update lost rollback ID')

    def test_preflight_payload_uses_stdin_and_fails_without_echoing_sqlite_details(self):
        import io
        data = dict(optDir=str(self.root), lockPath='test', lockToken='fixture-only-value')
        payload = self.ci.REMOTE_PREFLIGHT_SCRIPT.replace(self.ci.REMOTE_VERIFY_LOCK_FUNC, '')
        self.source.write_bytes(b'invalid-database-fixture')
        with mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(data))), \
                self.assertRaisesRegex(SystemExit, '^Storage preflight failed;') as error:
            exec(payload, {'_verify_vm_lock': self.fence, '_fsync_dir': self.sync})
        self.fence.assert_called_with('test', 'fixture-only-value')
        self.assertNotIn('fixture', str(error.exception))
        self.assertEqual(list(self.folder.iterdir()), [])


class PetDeploymentTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pet = load_module('scripts/pet_runtime.py', 'pet_runtime')

    def test_rollout_matrix_and_failure_restore(self):
        p = self.pet
        for before in (False, True):
            for after in (False, True):
                with self.subTest(before=before, after=after), tempfile.TemporaryDirectory() as td:
                    root = Path(td).resolve()
                    cand, backup = root / 'candidate', root / 'backup'
                    backup.mkdir()
                    (cand / p.PET).mkdir(parents=True)
                    for name in (*p.FILES, 'private.onnx'):
                        (cand / p.PET / name).write_text('new')
                    (cand / 'family-hub').mkdir()
                    (cand / 'docker-compose.yml').write_text('services: {}\n')
                    if before:
                        (root / p.ACTIVE / p.PET).mkdir(parents=True)
                        (root / p.ACTIVE / p.PET / 'compose.yml').write_text('old')
                    if after:
                        (root / '.pet-review-enabled').write_text('true')
                    mount = str(root / '.pet-models') + ':false' if before else ''
                    with mock.patch.object(subprocess, 'check_output', return_value=mount), mock.patch.object(p, 'check_models') as check:
                        p.prepare(root, cand, backup, 'true')
                        self.assertEqual(check.call_count, int(after))
                    self.assertEqual(p.GUARD in (cand / 'docker-compose.yml').read_text(), after)
                    p.switch(root, cand, backup)
                    self.assertEqual('-f' in p.compose(root), after)
                    self.assertFalse((root / p.ACTIVE / p.PET / 'private.onnx').exists())
                    if after:
                        with mock.patch.object(subprocess, 'check_output', return_value='test-family-hub-pet:local'), mock.patch.object(subprocess, 'run', side_effect=subprocess.CalledProcessError(1, 'probe')):
                            with self.assertRaises(subprocess.CalledProcessError):
                                p.probe(root)
                    p.restore(root, backup)
                    p.restore(root, backup)
                    self.assertEqual('-f' in p.compose(root), before)
                    if before:
                        self.assertEqual((root / p.ACTIVE / p.PET / 'compose.yml').read_text(), 'old')
                    self.assertEqual((root / '.pet-review-enabled').exists(), after)

    def test_fail_closed_before_switch(self):
        p = self.pet
        with tempfile.TemporaryDirectory() as td, mock.patch.object(subprocess, 'check_output', return_value=''):
            root = Path(td)
            flag = root / '.pet-review-enabled'
            for value, enabled in [('yes', 'true'), ('true', 'false'), ('true', 'true')]:
                flag.write_text(value)
                with self.assertRaises(ValueError):
                    p.prepare(root, root / 'candidate', root / 'backup', enabled)
                self.assertFalse((root / p.ACTIVE).exists())
            with mock.patch.object(subprocess, 'check_output', return_value='unexpected:true'):
                with self.assertRaises(ValueError):
                    p.check_mount(root)

    def test_no_opt_in_allows_missing_containers_but_not_docker_failure(self):
        p = self.pet
        for running in ('', 'home-pingvin-share', 'home-family-hub'):
            with self.subTest(running=running), tempfile.TemporaryDirectory() as td:
                root = Path(td)
                backup = root / 'backup'
                backup.mkdir()
                with mock.patch.object(p, 'check_mount') as mount:
                    p.prepare(root, root / 'candidate', backup, 'false')
                    mount.assert_not_called()
                old = 'sha256:' + '0' * 64
                def output(cmd, **kw):
                    if 'ps' in cmd:
                        return running
                    return old + ':true' if 'Running' in cmd[-2] else old + ' old:local'
                tagged = set()
                def docker(cmd, **kw):
                    if cmd[2] == 'tag':
                        tagged.add(cmd[-1])
                    if cmd[2:4] == ['image', 'rm']:
                        tagged.discard(cmd[-1])
                    known = cmd[2:4] != ['image', 'inspect'] or cmd[-1] in tagged or cmd[-1] == old
                    return subprocess.CompletedProcess(cmd, 0 if known else 1, old if known else '',
                                                       '' if known else 'Error: No such image')
                with mock.patch.object(subprocess, 'check_output', side_effect=output), \
                        mock.patch.object(subprocess, 'run', side_effect=docker) as run, \
                        mock.patch('builtins.print'):
                    p.snapshot_images(root, backup, 'unit')
                    p.restore_services(root, backup)
                    p.cleanup_rollback_tags(backup, 'unit')
                    self.assertEqual({t for t in tagged if ":rollback-" in t}, set())
                    starts = [call.args[0] for call in run.call_args_list if 'up' in call.args[0]]
                    self.assertEqual(len(starts), int(bool(running)))
                    if running:
                        self.assertEqual(starts[0][-1], running.removeprefix('home-'))
                        self.assertIn('--no-deps', starts[0])
                    (root / '.pet-review-enabled').write_text('true')
                    with self.assertRaisesRegex(RuntimeError, 'rollback images'):
                        p.snapshot_images(root, backup, 'unit')
                with mock.patch.object(subprocess, 'check_output', side_effect=subprocess.CalledProcessError(1, 'ps')):
                    with self.assertRaises(subprocess.CalledProcessError):
                        p.snapshot_images(root, backup, 'unit')

    def test_compose_guard_rejects_bare_config(self):
        # Exercise real Compose interpolation on CI runners, without starting Docker services.
        if not shutil.which('docker'):
            self.skipTest('Docker Compose not installed')
        p = self.pet
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            overlay = root / p.ACTIVE / p.PET
            overlay.mkdir(parents=True)
            shutil.copyfile(Path(REPO_ROOT) / p.PET / 'compose.yml', overlay / 'compose.yml')
            (root / p.ACTIVE / 'compose.env').write_bytes(p.COMPOSE_ENV.encode())
            (root / '.env').write_text('APP_DOMAIN=hub.example.test\nACME_EMAIL=admin@example.test\n'
                                       'APP_URL=https://hub.example.test\nENABLE_IMMICH=true\n')
            (root / '.pet-review-enabled').write_text('true')
            base = (Path(REPO_ROOT) / 'docker-compose.yml').read_text(encoding='utf-8')
            (root / 'docker-compose.yml').write_text(base + '\n' + p.GUARD + '\n', encoding='utf-8')
            with mock.patch.object(p, 'DOCKER', ['docker']):
                bare = subprocess.run(['docker', 'compose', 'config', '--quiet'], cwd=root, capture_output=True)
                self.assertNotEqual(bare.returncode, 0)
                self.assertIn(b'reload-family-hub', bare.stderr)
                with mock.patch.object(p, 'check_mount'), mock.patch.object(p, 'check_models'):
                    self.assertEqual(p.runtime_settings(root), ('on', 'off', 'on'))

    def test_reload_locks_preflights_recreates_and_verifies(self):
        p = self.pet
        with tempfile.TemporaryDirectory() as td, ExitStack() as stack:
            root = Path(td).resolve()
            (root / '.deploy.lock').touch()
            state = root / '.last-deployed-commit.json'
            lock = mock.Mock(LOCK_EX=2, LOCK_NB=4)
            stack.enter_context(mock.patch.dict(sys.modules, fcntl=lock))
            run = stack.enter_context(mock.patch.object(subprocess, 'run'))
            probe = stack.enter_context(mock.patch.object(p, 'probe'))
            stack.enter_context(mock.patch.object(p, 'check_models'))
            stack.enter_context(mock.patch.object(p, 'verify_disk'))
            mount = stack.enter_context(mock.patch.object(subprocess, 'check_output', return_value=''))
            state.write_text('{"deployState":"pending"}')
            with self.assertRaisesRegex(RuntimeError, 'verified'):
                p.reload_family_hub(root)
            state.write_text('{"deployState":"verified"}')
            (root / '.pet-review-enabled').write_text('true')
            with self.assertRaisesRegex(ValueError, 'mismatch'):
                p.reload_family_hub(root)
            (root / p.ACTIVE / p.PET).mkdir(parents=True)
            (root / p.ACTIVE / p.PET / 'compose.yml').touch()
            (root / p.ACTIVE / 'compose.env').write_bytes(p.COMPOSE_ENV.encode())
            (root / 'docker-compose.yml').write_text(p.GUARD)
            for drift in ('', 'other:false', str(root / '.pet-models') + ':true'):
                mount.return_value = drift
                for action in (p.reload_family_hub, p.verify):
                    with self.assertRaisesRegex(ValueError, 'mount drift'):
                        action(root)
            run.assert_not_called()
            probe.assert_not_called()
            mount.return_value = str(root / '.pet-models') + ':false'
            hub = dict(environment=dict(ENABLE_IMMICH='true', VISION_PROVIDER='azure'),
                       image='hub-family-hub-pet:local', volumes=[dict(target='/models', read_only=True,
                       source=str(root / '.pet-models'))])
            config = SimpleNamespace(stdout=json.dumps({'services': {'family-hub': hub}}))
            for rc in (0, 10, 11, 12, 13, 14, 15, 16, 17, 125):
                run.reset_mock()
                run.side_effect = [config, None, config, SimpleNamespace(returncode=rc)]
                if rc:
                    with self.assertRaisesRegex(RuntimeError, 'verification failed'):
                        p.reload_family_hub(root)
                else:
                    p.reload_family_hub(root)
                self.assertEqual(lock.flock.call_args.args[1], 6)
                probe.assert_called_with(root)
                up = run.call_args_list[1].args[0]
                self.assertEqual(up.count('--env-file'), 2)
                self.assertIn('.env', up)
                self.assertIn(str(Path(p.ACTIVE) / p.PET / 'compose.yml'), up)
                self.assertIn('--no-deps', up)
                self.assertIn('--no-build', up)
                self.assertEqual(up[-2:], ['--force-recreate', 'family-hub'])
                self.assertEqual(run.call_args.args[0], p.DOCKER + ['exec', 'home-family-hub', 'node', '-e', p.LIVE_CHECK, 'on', 'azure', 'on'])
                self.assertEqual(run.call_args.kwargs['stderr'], subprocess.DEVNULL)
            run.reset_mock()
            lock.flock.side_effect = BlockingIOError()
            with self.assertRaises(BlockingIOError):
                p.reload_family_hub(root)
            run.assert_not_called()

    def test_live_check_executes_real_readiness_and_vision_loaders(self):
        # Substitute only the in-container filesystem layout and loopback health response.
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            db_path = root / 'fixture.db'
            db = sqlite3.connect(db_path)
            db.execute('CREATE TABLE app_kv (k TEXT PRIMARY KEY, v TEXT)')
            db.execute('CREATE TABLE vision_picks(cache_key TEXT PRIMARY KEY, best_id TEXT, reason TEXT)')
            db.execute('CREATE TABLE vision_month(month TEXT PRIMARY KEY, nanos INTEGER NOT NULL)')
            db.close()
            models = root / 'models'
            worker = root / 'worker'
            worker.mkdir()
            for file in ('worker.py', 'features.py', 'recognition.py'):
                (worker / file).touch()
            for name in self.pet.MODELS:
                model = models / name / 'onnx/model.onnx'
                model.parent.mkdir(parents=True)
                model.touch()
            secret = 'fixture-only-value'
            env = dict(PATH=os.environ['PATH'], ENABLE_IMMICH='true', VISION_PROVIDER='azure',
                       VISION_ENDPOINT='https://example.com', VISION_MODEL='test', VISION_API_KEY=secret,
                       HUB_DB_PATH=str(db_path), PET_MODEL_DIR=str(models), PET_REVIEW_DIR=str(worker), PET_PYTHON=sys.executable)
            if os.name == 'nt':
                env['SYSTEMROOT'] = os.environ['SYSTEMROOT']
            js = self.pet.LIVE_CHECK
            for src, dest in [('/models', str(models)), ('/opt/pet-review', str(worker)), ('/opt/pet-env/bin/python', sys.executable)]:
                js = js.replace("'" + src + "'", json.dumps(dest))

            def check(pets='on', provider='azure', healthy=True, cwd=Path(REPO_ROOT) / 'family-hub', immich='on', **extra):
                stub = r'''
const fault = process.env.FAULT;
global.fetch = async (url, options) => {
  if (options.redirect !== 'error' || !options.signal || options.headers || options.method) throw Error();
  if (url === 'http://photos.example.test/base/api/server/ping') {
    if (fault === 'no-ping') process.exit(99);
    if (fault === 'timeout') throw Error(process.env.VISION_API_KEY);
    return new Response(fault === 'bad-pong' ? '{}' : '{"res":"pong"}', {status:fault === 'bad-status' ? 503 : 200});
  }
  const {origin, pathname, search} = new URL(url);
  if (origin !== 'http://127.0.0.1:3100') throw Error();
  if (pathname === '/api/family/health') return Response.json({ok:true,service:'family-hub'});
  if (pathname === '/') {
    const html = `<html><link href="/manifest.webmanifest?v=123456789a"><link href="https://example.com/icon">
      <link href="/assets/family/styles.css?v=123456789a"><script src="/assets/family/jsQR.js?v=123456789a"></script>
      <script src="/assets/family/app.js?v=123456789a"></script></html>`;
    return new Response(fault === 'no-app' ? html.replace('app.js','other.js') : html,
      {status:fault === 'home' ? 503 : 200, headers:{'content-type':'text/html; charset=utf-8'}});
  }
  if (search !== '?v=123456789a') throw Error();
  if (pathname.endsWith('styles.css') && fault === 'empty') return new Response('');
  if (pathname.endsWith('jsQR.js') && fault === 'asset') return new Response('bad', {status:404});
  if (pathname.endsWith('app.js') && fault === 'fallback') return new Response('error', {headers:{'content-type':'text/html'}});
  return new Response('fixture');
};
'''
                if not healthy:
                    stub = stub.replace('ok:true', 'ok:false') + 'global.setTimeout=resolve=>resolve();\n'
                env['IMMICH_INTERNAL_URL'] = 'http://photos.example.test/base/'
                proc = subprocess.run(['node', '-e', stub + js, pets, provider, immich], cwd=cwd,
                                      env={**env, **extra}, capture_output=True, timeout=10)
                self.assertNotIn(secret.encode(), proc.stdout + proc.stderr)
                return proc.returncode
            self.assertEqual(check(), 0)
            self.assertEqual(check(healthy=False), 10)
            for fault in ('home', 'no-app', 'empty', 'asset', 'fallback'):
                self.assertEqual(check(FAULT=fault), 15, fault)
            for fault in ('timeout', 'bad-status', 'bad-pong'):
                self.assertEqual(check(FAULT=fault), 16, fault)
            self.assertEqual(check('off', 'off', VISION_PROVIDER='off', FAULT='timeout'), 16)
            self.assertEqual(check('off', 'off', VISION_PROVIDER='off', ENABLE_IMMICH='false', immich='off', FAULT='no-ping'), 0)
            self.assertEqual(check('off', 'off', VISION_PROVIDER='off', ENABLE_IMMICH='false'), 14)
            self.assertEqual(check('off', cwd=root), 13, 'missing vision-picker module')
            for bad in [dict(VISION_API_KEY=''), dict(VISION_PROVIDER='off'), dict(VISION_INPUT_USD_PER_M='bad'),
                        dict(ENABLE_IMMICH='false'), dict(PET_REVIEW_DIR='')]:
                self.assertNotEqual(check(**bad), 0)
            model.unlink()
            self.assertEqual(check(), 11)
            self.assertEqual(check('off'), 0)
            with closing(sqlite3.connect(db_path)) as db:
                db.execute("INSERT INTO vision_month VALUES (strftime('%Y-%m','now'), -1)")
                db.commit()
                self.assertEqual(check('off'), 17)
                db.execute('DROP TABLE vision_month')
                self.assertEqual(check('off'), 17)
                db.execute('CREATE TABLE vision_month(month TEXT PRIMARY KEY, nanos INTEGER NOT NULL)')
                db.execute('DROP TABLE vision_picks')
                self.assertEqual(check('off'), 17)
                self.assertEqual(check('off', 'off', VISION_PROVIDER='off'), 0)
                self.assertFalse(db.execute("SELECT 1 FROM sqlite_master WHERE name='vision_picks'").fetchone())
                db.execute("INSERT INTO app_kv VALUES ('vision', 'broken')")
                db.commit()
            self.assertNotEqual(check('off'), 0)
            self.assertEqual(check('off', 'off', VISION_PROVIDER='off'), 0)

    def test_gate6_disk_reports_space_without_cleanup(self):
        g = 1024**3
        with mock.patch.object(shutil, 'disk_usage') as usage, mock.patch.object(subprocess, 'run') as run, \
                mock.patch('builtins.print') as log:
            usage.return_value = (10*g, 9*g, g)
            self.pet.verify_disk()
            usage.assert_called_with('/')
            self.assertIn('10.0% (1.00 GiB)', log.call_args.args[0])
            for free, total in [(g-1, 5*g), (2*g-1, 20*g), (0, 0)]:
                usage.return_value = (total, total-free, free)
                with self.assertRaisesRegex(RuntimeError, 'root disk'):
                    self.pet.verify(Path('.'))
            run.assert_not_called()

    def test_verify_restore_rejects_drift_stopped_and_incomplete(self):
        p = self.pet
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / '.pet-review-enabled').write_text('true')
            snap = root / 'prev-images.json'
            h, q = 'sha256:' + '1' * 64, 'sha256:' + '2' * 64
            meta = dict(hubImageId=h, hubImageTag='hub:local', pingvinImageId=q, pingvinImageTag='share:local')
            snap.write_text(json.dumps(meta))
            with mock.patch.object(subprocess, 'check_output', side_effect=['', h + ':true', q + ':true']):
                p.verify_restore(root, root)
            for values in (['unexpected:true'], ['', 'other:true'], ['', h + ':false'], ['', h + ':true', q + ':false']):
                with self.subTest(values=values), mock.patch.object(subprocess, 'check_output', side_effect=values):
                    with self.assertRaises((ValueError, RuntimeError)):
                        p.verify_restore(root, root)
            snap.write_text(json.dumps(dict(meta, hubImageId='', hubImageTag='')))
            with self.assertRaisesRegex(RuntimeError, 'Incomplete'):
                p.verify_restore(root, root)

    def test_restore_pending_fenced_and_first_deploy(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            state = root / '.last-deployed-commit.json'
            for previous in (None, {}, {'gitSha': ''}, {'gitSha': 'a' * 40, 'deployState': 'verified'}):
                cur = dict(deployState='pending', rolloutId='current', lastVerified=previous)
                state.write_text(json.dumps(cur))
                with self.assertRaises(RuntimeError):
                    self.pet.restore_pending(root, 'stale')
                self.assertEqual(json.loads(state.read_text()), cur)
                self.pet.restore_pending(root, 'current')
                if previous and previous.get('gitSha'):
                    self.assertEqual(json.loads(state.read_text()), previous)
                else:
                    self.assertFalse(state.exists())

    def test_smoke_allowlist(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / 'sample'
            cmd = [sys.executable, '-B', str(Path(REPO_ROOT) / 'scripts/deploy_helpers.py'), 'smoke-env', str(path)]
            path.write_text('APP_URL=https://hub.example.test\nUNRELATED=ignored\nENABLE_IMMICH=true\n')
            result = json.loads(subprocess.check_output(cmd))
            self.assertEqual(set(result), {'APP_URL', 'PHOTOS_PUBLIC_URL', 'ENABLE_IMMICH', 'ENABLE_ARTIFACT_HOST'})
            self.assertEqual(result['ENABLE_IMMICH'], 'true')
            for raw, expected in [('', 'false'), ('"  "', 'false'), ('" TrUE "', 'true'), ('FalSe', 'false')]:
                path.write_text(f'ENABLE_IMMICH={raw}\nENABLE_ARTIFACT_HOST={raw}\n')
                flags = json.loads(subprocess.check_output(cmd))
                self.assertEqual(flags['ENABLE_IMMICH'], expected)
                self.assertEqual(flags['ENABLE_ARTIFACT_HOST'], expected)
                self.assertEqual(subprocess.check_output(cmd[:3] + ['feature-flag', str(path), 'ENABLE_IMMICH'], text=True), expected)
            path.write_text('ENABLE_IMMICH=yes\n')
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)
            path.write_text('APP_URL=https://hub.example.test/?invalid\n')
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)


class ContainerdDocker:
    """Fake Docker 29 containerd image store, enough for the rollout, rollback and settlement paths.

    Unlike the classic overlay2 store, an image that loses its last tag and is not
    used by any container is reclaimed at once, so its bare sha256 ID disappears.
    """
    HUB, PINGVIN = 'home-hub-family-hub-pet:local', 'home-hub-pingvin-share:latest'

    def __init__(self, hub, pingvin, hub_tag=HUB, pingvin_tag=PINGVIN):
        self.service_tags = {'family-hub': hub_tag, 'pingvin-share': pingvin_tag}
        self.tags = {hub_tag: hub, pingvin_tag: pingvin}
        self.containers = {'home-family-hub': [hub, hub_tag], 'home-pingvin-share': [pingvin, pingvin_tag]}
        self.images = {hub, pingvin}
        self.faults = {}  # (verb, ref) -> stderr of a failure, or (returncode, stdout, stderr)
        self.caddy_fail = False
        self.log = []

    def gc(self):
        self.images &= set(self.tags.values()) | {image for image, _ in self.containers.values()}

    def resolve(self, ref):
        return self.tags.get(ref) or (ref if ref in self.images else None)

    def build(self, image_ids):
        # docker compose build: the production tags move to freshly built (or cached) images.
        for tag, image in image_ids.items():
            self.images.add(image)
            self.tags[tag] = image
        self.gc()

    def up(self, services):
        for service in services:
            tag = self.service_tags[service]
            self.containers['home-' + service] = [self.tags[tag], tag]
        self.gc()

    def temporary_tags(self):
        return sorted(t for t in self.tags if ':rollback-' in t)

    def mutations(self):
        return [c for c in self.log if c[2] == 'tag' or c[2:4] == ['image', 'rm']]

    def _result(self, cmd, code=0, out='', err='', check=False):
        if code and check:
            raise subprocess.CalledProcessError(code, cmd, out, err)
        return subprocess.CompletedProcess(cmd, code, out, err)

    def run(self, cmd, check=False, **kw):
        self.log.append(cmd)
        assert cmd[:2] == ['sudo', 'docker'], cmd
        args = cmd[2:]
        if 'compose' in args:
            if 'up' in args:
                services = [a for a in args[args.index('up') + 1:] if not a.startswith('-')]
                if 'caddy' in services:
                    return self._result(cmd, int(self.caddy_fail), check=check)
                self.up(services)
            return self._result(cmd)
        if args[:2] == ['exec', 'home-caddy']:
            return self._result(cmd, int(self.caddy_fail), check=check)
        if args[0] in ('ps', 'builder'):
            return self._result(cmd, 1, err='not simulated', check=check)  # storage clean() is best effort
        if args[:3] == ['inspect', '--type', 'container']:
            return self._result(cmd, out=self.containers[args[-1]][0])
        verb, ref = (args[0], args[-1]) if args[0] == 'tag' else (' '.join(args[:2]), args[-1])
        if (verb, ref) in self.faults:
            fault = self.faults[verb, ref]
            code, out, err = fault if isinstance(fault, tuple) else (1, '', fault)
            return self._result(cmd, code, out, err, check)
        missing = f'Error response from daemon: No such image: {ref}'
        if verb == 'tag':
            image = self.resolve(args[1])
            if image is None:
                return self._result(cmd, 1, err=f'Error response from daemon: No such image: {args[1]}', check=check)
            self.tags[args[2]] = image
            self.gc()
            return self._result(cmd)
        if verb == 'image inspect':
            image = self.resolve(ref)
            return self._result(cmd, 0 if image else 1, (image or '') + '\n', '' if image else missing, check)
        if verb == 'image rm':
            if ref not in self.tags:
                return self._result(cmd, 1, err=missing, check=check)
            image = self.tags.pop(ref)
            if image not in self.tags.values() and image in {i for i, _ in self.containers.values()}:
                self.tags[ref] = image
                return self._result(cmd, 1, err='conflict: image is being used by a container', check=check)
            self.gc()
            return self._result(cmd)
        raise AssertionError(cmd)

    def check_output(self, cmd, **kw):
        self.log.append(cmd)
        args = cmd[2:]
        if args[0] == 'ps':
            return '\n'.join(self.containers)
        if args[:2] == ['inspect', '-f'] and args[-1] in self.containers:
            image, tag = self.containers[args[-1]]
            return {'{{.Image}} {{.Config.Image}}': f'{image} {tag}\n', '{{.Image}}': image + '\n',
                    '{{.Image}}:{{.State.Running}}': f'{image}:true\n'}[args[2]]
        raise AssertionError(cmd)


class Docker29RollbackTagTest(unittest.TestCase):
    """Regression: Docker 29 containerd lost the replaced image before a Gate 6 rollback."""
    OLD_HUB, OLD_PINGVIN = 'sha256:' + 'a' * 64, 'sha256:' + 'b' * 64
    NEW_HUB, NEW_PINGVIN = 'sha256:' + 'c' * 64, 'sha256:' + 'd' * 64
    ROLLOUT = 'ci-20270102T000000Z-0123abcd'

    def setUp(self):
        self.pet = load_module('scripts/pet_runtime.py', 'pet_runtime')
        self.storage = load_module('scripts/deploy_storage.py', 'deploy_storage')
        self.ci = load_module('scripts/ci-deploy-to-vm.py', 'ci_deploy')
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.backup = self.make_backup(self.ROLLOUT)
        self.docker = ContainerdDocker(self.OLD_HUB, self.OLD_PINGVIN)
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(mock.patch.object(subprocess, 'run', side_effect=self.docker.run))
        self.stack.enter_context(mock.patch.object(subprocess, 'check_output', side_effect=self.docker.check_output))
        # deploy_storage imports the admitted pet_runtime lazily; CI bootstraps it in memory.
        self.stack.enter_context(mock.patch.dict(sys.modules, pet_runtime=self.pet))
        self.log = self.stack.enter_context(mock.patch('builtins.print'))

    def make_backup(self, rollout):
        # Host layout: ci-deploy-to-vm.py and deploy.sh name the snapshot after the rollout.
        backup = self.root / ('.deploy-rollback-' + rollout)
        backup.mkdir()
        (backup / 'pet-state').write_text('off')
        return backup

    def tag(self, service, rollout=None):
        return f'mikan-hub-deploy-managed:rollback-{service}-{rollout or self.ROLLOUT}'

    def printed(self):
        return ' '.join(str(c.args[0]) for c in self.log.call_args_list if c.args)

    def release_new_images(self, hub=None, pingvin=None):
        # Step 4 of the rollout: compose build overwrites the production tags, then up -d.
        d = self.docker
        d.build({d.HUB: hub or self.NEW_HUB, d.PINGVIN: pingvin or self.NEW_PINGVIN})
        d.up(['pingvin-share', 'family-hub'])

    def snapshot(self, backup=None):
        return json.loads(((backup or self.backup) / 'prev-images.json').read_text())

    def write_snapshot(self, **changes):
        data = self.snapshot()
        data.update(changes)
        for key in [k for k, v in changes.items() if v is ...]:
            del data[key]
        (self.backup / 'prev-images.json').write_text(json.dumps(data))

    def test_gate6_rollback_survives_containerd_reclaiming_replaced_images(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        # Without a pin the containerd store has reclaimed both old digests here, and a
        # bare `docker tag sha256:<old> <tag>` fails with "No such image" (the pre-fix bug).
        self.pet.restore_services(self.root, self.backup)
        snap = self.snapshot()
        self.assertEqual((snap['hubRollbackTag'], snap['pingvinRollbackTag']), (self.tag('hub'), self.tag('pingvin')))
        self.assertEqual((snap['hubImageId'], snap['hubImageTag'], snap['rolloutId']), (self.OLD_HUB, d.HUB, self.ROLLOUT))
        self.assertEqual(d.containers['home-family-hub'][0], self.OLD_HUB)
        self.assertEqual(d.containers['home-pingvin-share'][0], self.OLD_PINGVIN)
        self.assertEqual((d.tags[d.HUB], d.tags[d.PINGVIN]), (self.OLD_HUB, self.OLD_PINGVIN))
        retags = [c[3] for c in d.log if c[2] == 'tag' and c[-1] in (d.HUB, d.PINGVIN)]
        self.assertEqual(retags, [self.tag('hub'), self.tag('pingvin')])
        self.assertEqual(d.temporary_tags(), [self.tag('hub'), self.tag('pingvin')],
                         'restore_services keeps the pins until the whole rollback has finished')
        self.pet.cleanup_rollback_tags(self.backup, self.ROLLOUT)
        self.assertEqual(d.temporary_tags(), [])
        # Same digest as the production tag: removing the pin only untags.
        self.assertEqual((d.tags[d.HUB], d.resolve(self.OLD_HUB)), (self.OLD_HUB, self.OLD_HUB))

    def test_unpinned_bare_image_id_is_gone_after_release(self):
        # Documents the production failure: a legacy snapshot cannot recover, and says so first.
        d = self.docker
        self.release_new_images()
        self.assertIsNone(d.resolve(self.OLD_HUB))
        (self.backup / 'prev-images.json').write_text(json.dumps(dict(
            hubImageId=self.OLD_HUB, hubImageTag=d.HUB, pingvinImageId=self.OLD_PINGVIN, pingvinImageTag=d.PINGVIN)))
        with self.assertRaisesRegex(RuntimeError, 'missing or no longer matches'):
            self.pet.restore_services(self.root, self.backup)
        self.assertEqual(d.mutations(), [], 'failed before touching any production tag')

    def test_legacy_snapshot_still_restores_when_image_survives(self):
        d = self.docker
        (self.backup / 'prev-images.json').write_text(json.dumps(dict(
            hubImageId=self.OLD_HUB, hubImageTag=d.HUB, pingvinImageId=self.OLD_PINGVIN, pingvinImageTag=d.PINGVIN)))
        d.tags['keep:old-hub'], d.tags['keep:old-pingvin'] = self.OLD_HUB, self.OLD_PINGVIN  # classic store keeps it
        self.release_new_images()
        self.pet.restore_services(self.root, self.backup)
        self.pet.cleanup_rollback_tags(self.backup)
        self.assertEqual(d.containers['home-family-hub'][0], self.OLD_HUB)
        self.assertIn('Legacy snapshot', self.printed())

    def run_rollback_payload(self, rollout=None):
        data = dict(optDir=str(self.root), lockPath='test', lockToken='test', rolloutId=rollout or self.ROLLOUT)
        code = self.ci.REMOTE_ROLLBACK_ROLLOUT_SCRIPT.replace(self.ci.REMOTE_VERIFY_LOCK_FUNC, '')
        with mock.patch.object(sys, 'argv', ['test', base64.b64encode(json.dumps(data).encode()).decode()]), \
                mock.patch.object(sys, 'path', sys.path.copy()):
            exec(code, {'_verify_vm_lock': mock.Mock(), '_fsync_dir': mock.Mock()})

    def test_interrupted_rollback_can_be_retried_until_it_completes(self):
        d = self.docker
        state = self.root / '.last-deployed-commit.json'
        state.write_text(json.dumps(dict(deployState='pending', rolloutId=self.ROLLOUT, lastVerified=None)))
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        d.caddy_fail = True  # 1st attempt: services restored, Caddy recovery fails
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_rollback_payload()
        self.assertEqual(d.containers['home-family-hub'][0], self.OLD_HUB)
        self.assertTrue(state.exists() and self.backup.exists())
        self.assertEqual(d.temporary_tags(), [self.tag('hub'), self.tag('pingvin')])
        d.caddy_fail = False  # 2nd attempt: restoring the deployment state fails
        real = self.pet.restore_pending
        with mock.patch.object(self.pet, 'restore_pending', side_effect=OSError('state write failed')):
            with self.assertRaisesRegex(OSError, 'state write failed'):
                self.run_rollback_payload()
        self.assertEqual(json.loads(state.read_text())['deployState'], 'pending')
        self.assertEqual(d.temporary_tags(), [self.tag('hub'), self.tag('pingvin')])
        with mock.patch.object(self.pet, 'restore_pending', wraps=real):
            self.run_rollback_payload()  # 3rd attempt completes
        self.assertFalse(state.exists(), 'first rollout: baseline restored to no state file')
        self.assertFalse(self.backup.exists())
        self.assertEqual(d.temporary_tags(), [])
        self.assertEqual((d.tags[d.HUB], d.tags[d.PINGVIN]), (self.OLD_HUB, self.OLD_PINGVIN))
        self.assertIn('[ROLLBACK OK]', self.printed())

    def test_rollback_chains_clean_tags_only_after_caddy_and_state(self):
        for script in (self.ci.REMOTE_ROLLOUT_SCRIPT, self.ci.REMOTE_ROLLBACK_ROLLOUT_SCRIPT):
            cleanup = script.index('cleanup_rollback_tags')
            self.assertLess(script.rindex('caddy', 0, cleanup), cleanup)
            self.assertLess(script.rindex('restore_pending', 0, cleanup), cleanup)
            self.assertLess(cleanup, script.index('rmtree(backup_dir', cleanup))
            self.assertNotIn('cleanup_rollback_tags', script[:script.index('restore_services')])
        deploy = Path(REPO_ROOT, 'scripts/deploy.sh').read_text(encoding='utf-8')
        start, end = deploy.index('restore_snapshot() {'), deploy.index('\n}\n', deploy.index('restore_snapshot() {'))
        body = deploy[start:end]
        self.assertLess(body.index('caddy reload'), body.index('cleanup-rollback-tags'))
        self.assertLess(body.index('cleanup-rollback-tags'), body.index('rm -rf "${BACKUP_DIR}"'))
        gate6 = deploy[deploy.index("<< 'REMOTE_RB'"):deploy.index('\nREMOTE_RB\n')]
        self.assertLess(gate6.index('restore-pending'), gate6.index('cleanup-rollback-tags'))
        self.assertLess(gate6.index('cleanup-rollback-tags'), gate6.index('rm -rf "${BACKUP_DIR}"'))

    def verified(self, rollout):
        verified = dict(deployState='verified', rolloutId=rollout, gitSha='a' * 40)
        for name in ('.last-deployed-commit.json', '.last-verified-commit.json'):
            (self.root / name).write_text(json.dumps(verified))

    def pending(self, rollout, last=None):
        (self.root / '.last-deployed-commit.json').write_text(
            json.dumps(dict(deployState='pending', rolloutId=rollout, gitSha='a' * 40, lastVerified=last)))

    def promote(self, rollout, backup, path='ci'):
        # Standard order: nothing changes while pending; mark verified; then settle the
        # rollback tags. CI: deploy_storage.cleanup_verified; manual: deploy.sh's CLI step.
        self.pending(rollout)
        before = (dict(self.docker.tags), self.previous_bytes())
        self.verified(rollout)
        self.assertEqual((dict(self.docker.tags), self.previous_bytes()), before, 'no change before verified')
        if path == 'ci':
            with mock.patch.object(self.storage, 'clean') as clean:
                self.storage.cleanup_verified(self.root, rollout, 'a' * 40, mock.Mock(), mock.Mock())
            clean.assert_called_once()
            self.assertFalse(backup.exists())
        else:
            with mock.patch.object(Path, 'cwd', return_value=self.root):
                self.pet.main('settle-verified', str(backup), rollout)
            shutil.rmtree(backup)

    def previous_bytes(self):
        path = self.root / self.pet.PREVIOUS
        return path.read_bytes() if path.exists() else None

    def record(self):
        return json.loads((self.root / self.pet.PREVIOUS).read_text())

    def managed_tags(self):
        return {t: i for t, i in self.docker.tags.items() if t.startswith('mikan-hub-deploy-managed:')}

    def kept(self, service, rollout, image):
        return {'tag': self.tag(service, rollout), 'imageId': image}

    def release(self, rollout, path='ci', **images):
        backup = self.make_backup(rollout)
        self.pet.snapshot_images(self.root, backup)
        self.release_new_images(**images)
        self.promote(rollout, backup, path)

    def test_verified_release_keeps_the_replaced_image_tag_and_retires_the_rest(self):
        d = self.docker
        newest, newer_pingvin = 'sha256:' + 'e' * 64, 'sha256:' + '9' * 64
        # CI, both images replaced: this rollout's tags become the kept previous images.
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.promote(self.ROLLOUT, self.backup, 'ci')
        first = dict(hubImageId=self.OLD_HUB, pingvinImageId=self.OLD_PINGVIN, retireTags=[],
                     keptTags=dict(hub=self.kept('hub', self.ROLLOUT, self.OLD_HUB),
                                   pingvin=self.kept('pingvin', self.ROLLOUT, self.OLD_PINGVIN)))
        self.assertEqual(self.record(), first)
        self.assertEqual(self.managed_tags(), {self.tag('hub'): self.OLD_HUB, self.tag('pingvin'): self.OLD_PINGVIN})
        self.assertEqual(d.resolve(self.OLD_HUB), self.OLD_HUB, 'previous stable image survives containerd GC')
        # Manual, config-only (same digests): the older images stay kept, the new tags go.
        self.release('manual-config-only', 'manual')
        self.assertEqual(self.record(), first)
        self.assertEqual(self.managed_tags(), {self.tag('hub'): self.OLD_HUB, self.tag('pingvin'): self.OLD_PINGVIN})
        # CI, only hub replaced: the hub slot rotates, the reused pingvin image keeps A.
        self.release('ci-third', 'ci', hub=newest)
        self.assertEqual(self.record(), dict(first, hubImageId=self.NEW_HUB, keptTags=dict(
            first['keptTags'], hub=self.kept('hub', 'ci-third', self.NEW_HUB))))
        self.assertEqual(self.managed_tags(), {self.tag('hub', 'ci-third'): self.NEW_HUB,
                                               self.tag('pingvin'): self.OLD_PINGVIN})
        self.assertIsNone(d.resolve(self.OLD_HUB), 'the image two releases back may be reclaimed')
        # Manual, pingvin replaced too.
        self.release('manual-fourth', 'manual', hub=newest, pingvin=newer_pingvin)
        self.assertEqual(self.managed_tags(), {self.tag('hub', 'ci-third'): self.NEW_HUB,
                                               self.tag('pingvin', 'manual-fourth'): self.NEW_PINGVIN})
        self.assertEqual(self.record()['retireTags'], [])

    def test_failure_between_the_two_verified_writes_rolls_back_cleanly(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.promote(self.ROLLOUT, self.backup)  # A (OLD) kept, B (NEW) live
        stable = (dict(self.managed_tags()), self.previous_bytes())
        last_verified = (self.root / '.last-verified-commit.json').read_text()
        second = self.make_backup('ci-second')
        self.pet.snapshot_images(self.root, second)
        self.release_new_images(hub='sha256:' + 'e' * 64, pingvin='sha256:' + '9' * 64)
        self.pending('ci-second', last=json.loads(last_verified))
        exits, runs = [], []
        with ExitStack() as stack:
            state = self.mark_verified_harness(stack, exits, runs)
            d.state_write_fails = True  # .last-verified-commit.json is written, the state file is not
            with self.assertRaisesRegex(RuntimeError, 'state write failed'):
                self.ci.mark_deploy_verified(self.mark_args('ci-second'))
            self.assertEqual(json.loads((self.root / '.last-verified-commit.json').read_text())['rolloutId'], 'ci-second')
            self.assertEqual(json.loads(state.read_text())['deployState'], 'pending')
            self.assertEqual(self.previous_bytes(), stable[1], 'nothing settled while pending')
            self.assertEqual(self.managed_tags(), dict(stable[0], **{self.tag('hub', 'ci-second'): self.NEW_HUB,
                                                                     self.tag('pingvin', 'ci-second'): self.NEW_PINGVIN}))
            # The retry finds the live service unhealthy and rolls back.
            d.state_write_fails, d.host_verify_fails = False, True
            with self.assertRaises(subprocess.CalledProcessError):
                self.ci.mark_deploy_verified(self.mark_args('ci-second'))
        self.assertEqual(runs, ['ci-second'])
        self.assertEqual((self.root / '.last-verified-commit.json').read_text(), last_verified, 'no split state')
        self.assertEqual(json.loads(state.read_text()), json.loads(last_verified))
        self.assertEqual((d.containers['home-family-hub'][0], d.tags[d.HUB]), (self.NEW_HUB, self.NEW_HUB))
        self.assertEqual((self.managed_tags(), self.previous_bytes()), stable, 'stable image A and record intact')
        self.assertEqual(d.resolve(self.OLD_HUB), self.OLD_HUB)
        self.assertFalse(second.exists())

    def test_rollback_of_a_first_rollout_removes_the_verified_record_again(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.pending(self.ROLLOUT)
        exits, runs = [], []
        with ExitStack() as stack:
            self.mark_verified_harness(stack, exits, runs)
            d.state_write_fails = True
            with self.assertRaisesRegex(RuntimeError, 'state write failed'):
                self.ci.mark_deploy_verified(self.mark_args(self.ROLLOUT))
            d.state_write_fails, d.host_verify_fails = False, True
            with self.assertRaises(subprocess.CalledProcessError):
                self.ci.mark_deploy_verified(self.mark_args(self.ROLLOUT))
        for name in ('.last-deployed-commit.json', '.last-verified-commit.json'):
            self.assertFalse((self.root / name).exists(), name)
        self.assertEqual(self.managed_tags(), {})
        self.assertIsNone(self.previous_bytes())

    def test_gc_retries_after_temporary_docker_errors_in_the_same_and_next_round(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.promote(self.ROLLOUT, self.backup)
        # Round 2 replaces hub: the old kept hub tag is retired, but Docker fails once.
        second = self.make_backup('ci-second')
        self.pet.snapshot_images(self.root, second)
        self.release_new_images(hub='sha256:' + 'e' * 64)
        self.verified('ci-second')
        d.faults['image rm', self.tag('hub')] = 'Error response from daemon: busy'
        with mock.patch.object(self.storage, 'clean'):
            with self.assertRaisesRegex(RuntimeError, 'stay recorded'):
                self.storage.cleanup_verified(self.root, 'ci-second', 'a' * 40, mock.Mock(), mock.Mock())
            self.assertEqual(self.record()['retireTags'], [self.kept('hub', self.ROLLOUT, self.OLD_HUB)])
            self.assertEqual(self.record()['keptTags']['hub'], self.kept('hub', 'ci-second', self.NEW_HUB))
            self.assertNotIn(self.tag('pingvin', 'ci-second'), d.tags, 'the reused image tag was retired')
            self.assertTrue(second.exists())
            d.faults.clear()  # same round: rerunning the cleanup finishes it
            self.storage.cleanup_verified(self.root, 'ci-second', 'a' * 40, mock.Mock(), mock.Mock())
        self.assertFalse(second.exists())
        self.assertEqual(self.record()['retireTags'], [])
        self.assertNotIn(self.tag('hub'), d.tags)
        # Round 3 fails the same way and is not rerun; round 4 removes the leftover too.
        third = self.make_backup('ci-third')
        self.pet.snapshot_images(self.root, third)
        self.release_new_images(hub='sha256:' + '7' * 64)
        self.verified('ci-third')
        d.faults['image rm', self.tag('hub', 'ci-second')] = 'Cannot connect to the Docker daemon'
        with mock.patch.object(self.storage, 'clean'):
            with self.assertRaisesRegex(RuntimeError, 'stay recorded'):
                self.storage.cleanup_verified(self.root, 'ci-third', 'a' * 40, mock.Mock(), mock.Mock())
        d.faults.clear()
        self.release('ci-fourth', hub='sha256:' + '6' * 64)
        self.assertEqual(self.record()['retireTags'], [])
        self.assertEqual(self.managed_tags(), {self.tag('hub', 'ci-fourth'): 'sha256:' + '7' * 64,
                                               self.tag('pingvin'): self.OLD_PINGVIN})

    def settle_refused_keeping_a(self, pattern, second):
        d = self.docker
        before = (self.previous_bytes(), dict(self.managed_tags()))
        with mock.patch.object(self.storage, 'clean') as clean:
            with self.assertRaisesRegex(RuntimeError, pattern):
                self.storage.cleanup_verified(self.root, 'ci-second', 'a' * 40, mock.Mock(), mock.Mock())
        clean.assert_not_called()
        self.assertEqual((self.previous_bytes(), dict(self.managed_tags())), before, 'nothing committed or retired')
        self.assertEqual(d.tags[self.tag('hub')], self.OLD_HUB, 'kept image A intact')
        self.assertEqual(d.resolve(self.OLD_HUB), self.OLD_HUB)
        self.assertTrue(second.exists())
        self.assertFalse(any(c[2:4] == ['image', 'rm'] for c in d.log))

    def test_settlement_validates_kept_tags_before_committing(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.promote(self.ROLLOUT, self.backup)  # kept: A (OLD) for both services
        second = self.make_backup('ci-second')
        self.pet.snapshot_images(self.root, second)
        self.release_new_images(hub='sha256:' + 'e' * 64)  # hub rotates, pingvin keeps A
        self.verified('ci-second')
        d.log.clear()
        foreign = 'sha256:' + 'f' * 64
        d.images.add(foreign)
        cases = [('kept pingvin tag deleted', lambda: d.tags.pop(self.tag('pingvin'))),
                 ('kept pingvin tag moved', lambda: d.tags.__setitem__(self.tag('pingvin'), foreign)),
                 ('new kept hub tag moved', lambda: d.tags.__setitem__(self.tag('hub', 'ci-second'), foreign))]
        for name, break_it in cases:
            with self.subTest(name):
                saved = dict(d.tags)
                break_it()
                self.settle_refused_keeping_a('missing or has drifted', second)
                d.tags.clear()
                d.tags.update(saved)
        # A record that already lists a kept tag as retired is refused as well.
        record = self.record()
        (self.root / self.pet.PREVIOUS).write_text(json.dumps(dict(record, retireTags=[record['keptTags']['pingvin']])))
        self.settle_refused_keeping_a('both kept and retired', second)
        self.assertIn(self.tag('pingvin'), d.tags)
        (self.root / self.pet.PREVIOUS).write_text(json.dumps(record))
        with mock.patch.object(self.storage, 'clean'):
            self.storage.cleanup_verified(self.root, 'ci-second', 'a' * 40, mock.Mock(), mock.Mock())
        self.assertEqual(self.managed_tags(), {self.tag('hub', 'ci-second'): self.NEW_HUB,
                                               self.tag('pingvin'): self.OLD_PINGVIN})

    def test_mark_verified_refuses_a_pending_rollout_without_its_snapshot(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.pending(self.ROLLOUT)
        (self.backup / 'prev-images.json').unlink()
        exits = []
        with ExitStack() as stack:
            state = self.mark_verified_harness(stack, exits)
            with self.assertRaisesRegex(RuntimeError, 'pending but its rollback snapshot is missing'):
                self.ci.mark_deploy_verified(self.mark_args(self.ROLLOUT))
            self.assertEqual(json.loads(state.read_text())['deployState'], 'pending')
            self.assertFalse((self.root / '.last-verified-commit.json').exists(), 'no verified record written')
            self.assertEqual(exits, [])
            # An already verified rollout with its snapshot gone is still finished idempotently.
            shutil.rmtree(self.backup)
            self.verified(self.ROLLOUT)
            self.assertEqual(self.ci.mark_deploy_verified(self.mark_args(self.ROLLOUT)), 0)
        checks = [c for c in d.log if isinstance(c, list) and c and c[0] == 'ssh' and 'test -f' in c[-1]]
        self.assertEqual(len(checks), 1, 'the snapshot check runs only for a pending rollout')

    def test_gc_without_snapshot_refuses_overlapping_kept_and_retired_tags(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.promote(self.ROLLOUT, self.backup)  # kept: A for both services, no snapshot left
        record = self.record()
        broken = dict(record, retireTags=[record['keptTags']['pingvin']])
        (self.root / self.pet.PREVIOUS).write_text(json.dumps(broken))
        before = (self.previous_bytes(), dict(self.managed_tags()))
        d.log.clear()
        with mock.patch.object(self.storage, 'clean') as clean:  # CI: verified, snapshot gone
            with self.assertRaisesRegex(RuntimeError, 'both kept and retired'):
                self.storage.cleanup_verified(self.root, self.ROLLOUT, 'a' * 40, mock.Mock(), mock.Mock())
        clean.assert_not_called()
        with mock.patch.object(Path, 'cwd', return_value=self.root):  # deploy.sh: retire-old-tags
            with self.assertRaisesRegex(RuntimeError, 'both kept and retired'):
                self.pet.main('retire-old-tags')
        # A kept tag that drifted is refused by the standalone GC too.
        (self.root / self.pet.PREVIOUS).write_text(json.dumps(dict(record, retireTags=[])))
        d.tags[self.tag('hub')] = self.NEW_HUB
        with self.assertRaisesRegex(RuntimeError, 'missing or has drifted'):
            self.pet.retire_old_tags(self.root)
        d.tags[self.tag('hub')] = self.OLD_HUB
        (self.root / self.pet.PREVIOUS).write_text(json.dumps(broken))
        self.assertEqual((self.previous_bytes(), dict(self.managed_tags())), before)
        self.assertEqual((d.resolve(self.OLD_HUB), d.resolve(self.OLD_PINGVIN)), (self.OLD_HUB, self.OLD_PINGVIN))
        self.assertFalse(any(c[2:4] == ['image', 'rm'] for c in d.log), 'nothing removed')

    def test_restore_pending_refuses_a_corrupt_saved_verified_record(self):
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        last = dict(deployState='verified', rolloutId='ci-before', gitSha='b' * 40)
        self.pending(self.ROLLOUT, last=last)
        state = self.root / '.last-deployed-commit.json'
        verified = self.root / '.last-verified-commit.json'
        verified.write_text('{"deployState": "verified", "rolloutId": "' + self.ROLLOUT + '"}')
        saved = self.backup / self.pet.VERIFIED_BACKUP
        for content in ('{"gitSha": "bbbb', '[]', '{}', '{"gitSha": ""}', 'null'):
            with self.subTest(content=content):
                saved.write_text(json.dumps({'existed': True, 'content': content}))  # valid outer JSON
                with self.assertRaisesRegex(RuntimeError, 'invalid verified-record backup'):
                    self.pet.restore_pending(self.root, self.ROLLOUT)
                self.assertEqual(json.loads(state.read_text())['deployState'], 'pending')
                self.assertEqual(json.loads(verified.read_text())['rolloutId'], self.ROLLOUT, 'not overwritten')
                self.assertTrue(saved.exists())
        saved.write_text(json.dumps({'existed': True, 'content': json.dumps(last)}))
        self.pet.restore_pending(self.root, self.ROLLOUT)
        self.assertEqual((json.loads(verified.read_text()), json.loads(state.read_text())), (last, last))

    def test_restore_pending_refuses_a_snapshot_without_its_verified_backup(self):
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        last = dict(deployState='verified', rolloutId='ci-before', gitSha='b' * 40)
        self.pending(self.ROLLOUT, last=last)
        state = self.root / '.last-deployed-commit.json'
        saved = self.backup / self.pet.VERIFIED_BACKUP
        good = saved.read_text()
        self.assertEqual(json.loads(good), {'existed': False, 'content': None})
        for broken in (None, '{"previous": null}', '{"existed": true, "content": null}', 'not json'):
            with self.subTest(broken=broken):
                if broken is None:
                    saved.unlink()
                else:
                    saved.write_text(broken)
                with self.assertRaises((RuntimeError, ValueError)):
                    self.pet.restore_pending(self.root, self.ROLLOUT)
                self.assertEqual(json.loads(state.read_text())['deployState'], 'pending', 'state left for a retry')
        saved.write_text(good)
        (self.root / '.last-verified-commit.json').write_text('{"deployState": "verified", "rolloutId": "x"}')
        self.pet.restore_pending(self.root, self.ROLLOUT)
        self.assertFalse((self.root / '.last-verified-commit.json').exists())
        self.assertEqual(json.loads(state.read_text()), last)
        # A real legacy snapshot (no rollout id, no rollback tags) keeps working without it.
        legacy = self.make_backup('ci-legacy')
        (legacy / 'prev-images.json').write_text(json.dumps(dict(
            hubImageId=self.OLD_HUB, hubImageTag=self.docker.HUB, pingvinImageId='', pingvinImageTag='')))
        self.pending('ci-legacy', last=last)
        self.pet.restore_pending(self.root, 'ci-legacy')
        self.assertEqual(json.loads(state.read_text()), last)

    def test_drifted_retired_tag_is_reported_and_never_removed(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.promote(self.ROLLOUT, self.backup)
        second = self.make_backup('ci-second')
        self.pet.snapshot_images(self.root, second)
        self.release_new_images(hub='sha256:' + 'e' * 64)
        foreign = 'sha256:' + 'f' * 64
        d.images.add(foreign)
        d.tags[self.tag('hub')] = foreign  # someone moved the old kept tag
        self.verified('ci-second')
        with mock.patch.object(self.storage, 'clean'):
            with self.assertRaisesRegex(RuntimeError, 'stay recorded'):
                self.storage.cleanup_verified(self.root, 'ci-second', 'a' * 40, mock.Mock(), mock.Mock())
        self.assertEqual(d.tags[self.tag('hub')], foreign)
        self.assertIn('points to another image', self.printed())
        self.assertEqual(self.record()['retireTags'], [self.kept('hub', self.ROLLOUT, self.OLD_HUB)])
        self.assertTrue(second.exists())

    def test_existing_record_entries_are_validated(self):
        for bad in (dict(keptTags=dict(hub=dict(tag='home-hub-family-hub-pet:local', imageId=self.OLD_HUB))),
                    dict(keptTags=dict(hub=dict(tag=self.tag('pingvin'), imageId=self.OLD_HUB))),
                    dict(retireTags=[dict(tag='other:rollback-hub-x', imageId=self.OLD_HUB)]),
                    dict(retireTags=[dict(tag=self.tag('hub'), imageId='old')])):
            with self.subTest(bad=bad):
                (self.root / self.pet.PREVIOUS).write_text(json.dumps(bad))
                with self.assertRaisesRegex(ValueError, 'Invalid previous image record'):
                    self.pet.retire_old_tags(self.root)
        self.assertEqual(self.docker.mutations(), [])

    def release_variant(self, tag, image):
        # Switch family-hub between the plain and the pet image variant (different repositories).
        d = self.docker
        d.service_tags['family-hub'] = tag
        d.build({tag: image})
        d.up(['family-hub'])

    def test_pet_plain_pet_pet_variant_switches(self):
        d = self.docker
        plain = 'home-hub-family-hub:latest'
        images = ['sha256:' + c * 64 for c in '3456']  # B, C, D, E; the initial pet image A is OLD_HUB
        steps = [('r-plain-b', plain, images[0], 'ci'), ('r-pet-c', d.HUB, images[1], 'manual'),
                 ('r-pet-d', d.HUB, images[2], 'ci')]
        previous = self.OLD_HUB
        for rollout, tag, image, path in steps:
            with self.subTest(rollout=rollout):
                backup = self.make_backup(rollout)
                self.pet.snapshot_images(self.root, backup)
                self.release_variant(tag, image)
                self.promote(rollout, backup, path)
                self.assertEqual(d.containers['home-family-hub'], [image, tag])
                self.assertEqual(self.managed_tags(), {self.tag('hub', rollout): previous},
                                 'only the kept hub tag is left; reused pingvin tags were retired')
                self.assertEqual(self.record()['keptTags'], dict(hub=self.kept('hub', rollout, previous)))
                previous = image
        # Rolling back the next release restores the pet image it replaced, on its own tag.
        rollback = self.make_backup('r-plain-e')
        self.pet.snapshot_images(self.root, rollback)
        self.release_variant(plain, images[3])
        d.service_tags['family-hub'] = d.HUB  # the restored Compose files select the pet image again
        self.pet.restore_services(self.root, rollback)
        self.pet.cleanup_rollback_tags(rollback)
        self.assertEqual(d.containers['home-family-hub'], [images[2], d.HUB])
        self.assertEqual(self.managed_tags(), {self.tag('hub', 'r-pet-d'): images[1]}, 'kept tag untouched')

    def test_remote_cleanup_payload_travels_over_stdin(self):
        import io
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.verified(self.ROLLOUT)
        sent = {}

        def ssh(cmd, **kw):
            sent.update(cmd=cmd, input=kw['input'])
            return SimpleNamespace(returncode=0)
        lock = SimpleNamespace(assert_locked=mock.Mock(), lock_path='test', token='test')
        with mock.patch.object(subprocess, 'run', side_effect=ssh), \
                mock.patch.object(self.ci, 'resolve_ssh_bin', return_value='ssh'):
            self.ci.run_storage_remote('fixture', ['-T'], str(self.root), lock, self.ci.REMOTE_CLEANUP_BACKUP_SCRIPT,
                                       rolloutId=self.ROLLOUT, gitSha='a' * 40)
        command = ' '.join(sent['cmd'])
        self.assertLess(len(command), 200, 'far below the Windows 32,767-character command line limit')
        self.assertNotIn('def settle_verified', command)
        self.assertGreater(len(sent['input']), 30000, 'the payload embeds pet_runtime.py on stdin')
        # Run the remote side exactly as sshd would: python3 -B -c <runner> < stdin.
        envelope = json.loads(sent['input'])
        envelope['script'] = envelope['script'].replace(
            self.ci.REMOTE_VERIFY_LOCK_FUNC, 'def _verify_vm_lock(*a):\n    pass\ndef _fsync_dir(p):\n    pass\n')
        runner = shlex.split(sent['cmd'][-1])[-1]
        with mock.patch.dict(sys.modules), mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(envelope))):
            del sys.modules['pet_runtime']  # must come from the payload itself
            exec(runner, {})
        self.assertEqual(self.record()['keptTags']['hub'], self.kept('hub', self.ROLLOUT, self.OLD_HUB))
        self.assertEqual(self.managed_tags(), {self.tag('hub'): self.OLD_HUB, self.tag('pingvin'): self.OLD_PINGVIN})
        self.assertFalse(self.backup.exists())

    def mark_verified_harness(self, stack, exits, rollback_runs=None):
        # Run ci-deploy-to-vm.py --mark-verified against this fake host: storage payloads and
        # the locked rollback payload execute in process, state files live in self.root.
        import io
        ci, d = self.ci, self.docker
        state = self.root / '.last-deployed-commit.json'
        stub = 'def _verify_vm_lock(*a):\n    pass\ndef _fsync_dir(p):\n    pass\n'

        def storage(ssh_target, ssh_opts, opt_dir, lock_ctx, script, **fields):
            data = dict(optDir=str(self.root), lockPath='test', lockToken='test', **fields)
            with mock.patch.dict(sys.modules), mock.patch.object(sys, 'stdin', io.StringIO(json.dumps(data))):
                sys.modules.pop('pet_runtime', None)
                try:
                    exec(script.replace(ci.REMOTE_VERIFY_LOCK_FUNC, stub), {'__name__': '__main__'})
                except SystemExit as error:
                    if error.code:
                        exits.append(str(error.code))  # what the host prints to stderr
                        raise RuntimeError('Remote deployment storage guard failed') from None

        def rollback(ssh_target, ssh_opts, opt_dir, rollout_id, lock_ctx):
            self.run_rollback_payload(rollout_id)
            if rollback_runs is not None:
                rollback_runs.append(rollout_id)

        def ssh_or_docker(cmd, **kw):
            if cmd[0] == 'ssh':
                d.log.append(cmd)
                if cmd[-1].startswith('test -f '):  # the pending rollout's snapshot check
                    return subprocess.CompletedProcess(cmd, int(not Path(shlex.split(cmd[-1])[-1]).is_file()))
                if d.host_verify_fails:
                    raise subprocess.CalledProcessError(11, 'pet_runtime.py verify')
                return subprocess.CompletedProcess(cmd, 0)  # pet_runtime.py verify on the host
            return d.run(cmd, **kw)

        def write_state(target, opts, path, data, **kw):
            if d.state_write_fails and path.endswith('.last-deployed-commit.json'):
                raise RuntimeError('state write failed')
            Path(path).write_text(json.dumps(data))
        d.host_verify_fails = d.state_write_fails = False
        lease = stack.enter_context(mock.patch.object(ci, 'RemoteSshDeployLock', autospec=True))
        lease.return_value.__enter__.return_value = lease.return_value
        lease.return_value.lock_path, lease.return_value.token = 'test', 'test'
        stack.enter_context(mock.patch.object(ci, 'resolve_ssh_bin', return_value='ssh'))
        stack.enter_context(mock.patch.object(ci, 'read_last_deployed_state_remote',
                                              side_effect=lambda *a: json.loads(state.read_text())))
        stack.enter_context(mock.patch.object(ci, 'write_last_deployed_state_remote', side_effect=write_state))
        stack.enter_context(mock.patch.object(ci, 'run_storage_remote', side_effect=storage))
        stack.enter_context(mock.patch.object(ci, 'rollback_locked', side_effect=rollback))
        stack.enter_context(mock.patch.object(subprocess, 'run', side_effect=ssh_or_docker))
        return state

    def mark_args(self, rollout):
        return SimpleNamespace(github_sha='a' * 40, rollout_id=rollout, remote_opt_dir=self.root.as_posix(),
                               ssh_target='fixture', ssh_opts='-T', local_test_dir='')

    def test_mark_verified_entry_point_settles_after_verified_and_resumes(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.pending(self.ROLLOUT)
        exits = []
        with ExitStack() as stack:
            self.mark_verified_harness(stack, exits)
            self.assertEqual(self.ci.mark_deploy_verified(self.mark_args(self.ROLLOUT)), 0)
            for name in ('.last-deployed-commit.json', '.last-verified-commit.json'):
                self.assertEqual(json.loads((self.root / name).read_text())['deployState'], 'verified')
            self.assertFalse(self.backup.exists())
            self.assertEqual(self.record()['keptTags']['pingvin'], self.kept('pingvin', self.ROLLOUT, self.OLD_PINGVIN))
            # A verified rollout whose cleanup failed is finished by the same entry point.
            second = self.make_backup('ci-second')
            self.pet.snapshot_images(self.root, second)
            self.release_new_images(hub='sha256:' + 'e' * 64)
            self.verified('ci-second')
            d.faults = {('image rm', self.tag('hub')): 'Error response from daemon: busy'}
            with self.assertRaisesRegex(RuntimeError, 'storage guard failed'):
                self.ci.mark_deploy_verified(self.mark_args('ci-second'))
            self.assertIn('Verified cleanup incomplete', exits[-1])
            self.assertTrue(second.exists())
            d.faults = {}
            self.assertEqual(self.ci.mark_deploy_verified(self.mark_args('ci-second')), 0)
        self.assertFalse(second.exists())
        self.assertEqual(self.record()['retireTags'], [])
        self.assertEqual(self.managed_tags(), {self.tag('hub', 'ci-second'): self.NEW_HUB,
                                               self.tag('pingvin'): self.OLD_PINGVIN})

    def test_deploy_sh_promotion_refuses_pending_rollout_without_snapshot(self):
        bash = self.ci.resolve_bash_bin()
        deploy = Path(REPO_ROOT, 'scripts/deploy.sh').read_text(encoding='utf-8')
        promote = deploy[deploy.index("<< 'REMOTE_PROMOTE'\n") + len("<< 'REMOTE_PROMOTE'\n"):deploy.index('\nREMOTE_PROMOTE\n')]
        (self.root / 'promote.sh').write_text(promote + '\n', encoding='utf-8')
        (self.root / 'stubs.sh').write_text(
            'flock() { :; }\npython3() { "$REAL_PY" "$@"; }\n', encoding='utf-8')
        (self.root / 'scripts').mkdir()
        shutil.copyfile(Path(REPO_ROOT, 'scripts/pet_runtime.py'), self.root / 'scripts/pet_runtime.py')
        shutil.rmtree(self.backup)
        state = self.root / '.last-deployed-commit.json'

        def run():
            env = dict(os.environ, DEPLOY_DIR=self.root.as_posix(), GIT_SHA='a' * 40, ROLLOUT_ID=self.ROLLOUT,
                       REAL_PY=Path(sys.executable).as_posix(), BASH_ENV=(self.root / 'stubs.sh').as_posix(),
                       PYTHONDONTWRITEBYTECODE='1')
            return subprocess.run([bash, (self.root / 'promote.sh').as_posix()], env=env,
                                  capture_output=True, text=True, timeout=60)
        self.stack.close()  # this test runs the real promotion shell script: no Docker fakes needed
        self.pending(self.ROLLOUT)
        proc = run()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn('is pending but its rollback snapshot', proc.stderr)
        self.assertEqual(json.loads(state.read_text())['deployState'], 'pending', 'never promote write')
        self.assertFalse((self.root / '.last-verified-commit.json').exists())
        # A verified record of the same rollout with its snapshot already gone just re-promotes.
        self.verified(self.ROLLOUT)
        proc = run()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(state.read_text())['deployState'], 'verified')
        order = promote.index('\npromote write\n'), promote.index('settle-verified'), promote.index('rm -rf "${BACKUP_DIR}"')
        self.assertEqual(sorted(order), list(order), 'settle only after both verified records')

    def test_failed_production_retag_is_compensated_and_retry_succeeds(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        d.faults['tag', d.PINGVIN] = 'Error response from daemon: write failed'  # the second write
        with self.assertRaisesRegex(RuntimeError, 'rollback tags kept, rerun the rollback'):
            self.pet.restore_services(self.root, self.backup)
        self.assertEqual((d.tags[d.HUB], d.tags[d.PINGVIN]), (self.NEW_HUB, self.NEW_PINGVIN),
                         'first production tag put back')
        self.assertEqual(d.containers['home-family-hub'][0], self.NEW_HUB)
        self.assertEqual(d.temporary_tags(), [self.tag('hub'), self.tag('pingvin')])
        self.assertEqual([c[3:] for c in d.log if c[2] == 'tag' and c[-1] == d.HUB],
                         [[self.tag('hub'), d.HUB], [self.NEW_HUB, d.HUB]])
        del d.faults['tag', d.PINGVIN]
        self.pet.restore_services(self.root, self.backup)
        self.pet.cleanup_rollback_tags(self.backup)
        self.assertEqual((d.tags[d.HUB], d.tags[d.PINGVIN]), (self.OLD_HUB, self.OLD_PINGVIN))
        self.assertEqual(d.containers['home-pingvin-share'][0], self.OLD_PINGVIN)
        self.assertEqual(d.temporary_tags(), [])

    def test_existing_or_production_named_targets_are_never_overwritten(self):
        d = self.docker
        d.tags[self.tag('pingvin')] = 'sha256:' + 'f' * 64  # somebody else's tag with our name
        d.images.add('sha256:' + 'f' * 64)
        with self.assertRaisesRegex(RuntimeError, 'already exists'):
            self.pet.snapshot_images(self.root, self.backup)
        self.assertEqual(d.mutations(), [], 'all targets are checked before the first write')
        self.assertEqual(d.tags[self.tag('pingvin')], 'sha256:' + 'f' * 64)
        self.assertFalse((self.backup / 'prev-images.json').exists())
        # A production tag that happens to be the computed rollback name is refused too.
        clash = ContainerdDocker(self.OLD_HUB, self.OLD_PINGVIN, hub_tag=self.tag('hub'))
        with mock.patch.object(subprocess, 'run', side_effect=clash.run), \
                mock.patch.object(subprocess, 'check_output', side_effect=clash.check_output):
            with self.assertRaisesRegex(RuntimeError, 'equals a production tag'):
                self.pet.snapshot_images(self.root, self.backup)
        self.assertEqual(clash.mutations(), [])

    def test_services_sharing_one_repository_get_distinct_pins(self):
        shared = ContainerdDocker(self.OLD_HUB, self.OLD_PINGVIN, hub_tag='home-hub-shared:hub',
                                  pingvin_tag='home-hub-shared:share')
        with mock.patch.object(subprocess, 'run', side_effect=shared.run), \
                mock.patch.object(subprocess, 'check_output', side_effect=shared.check_output):
            self.pet.snapshot_images(self.root, self.backup)
            self.assertEqual(shared.temporary_tags(), [self.tag('hub'), self.tag('pingvin')])
            shared.build({'home-hub-shared:hub': self.NEW_HUB, 'home-hub-shared:share': self.NEW_PINGVIN})
            shared.up(['family-hub', 'pingvin-share'])
            self.pet.restore_services(self.root, self.backup)
            self.pet.cleanup_rollback_tags(self.backup)
        self.assertEqual((shared.tags['home-hub-shared:hub'], shared.tags['home-hub-shared:share']),
                         (self.OLD_HUB, self.OLD_PINGVIN))
        self.assertEqual(shared.temporary_tags(), [])

    def test_foreign_corrupt_or_drifted_tags_are_never_removed(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        good = self.snapshot()
        other = self.tag('hub', 'ci-other-rollout')
        d.tags[other] = self.OLD_HUB
        corrupt = [dict(hubRollbackTag=other),                      # another rollout's tag
                   dict(hubRollbackTag=d.HUB),                      # a production tag
                   dict(hubRollbackTag='home-hub-family-hub-pet@sha256:' + 'e' * 64),
                   dict(hubRollbackTag=None),                       # null entry
                   dict(pingvinRollbackTag=...),                    # only one key present
                   dict(rolloutId='ci-other-rollout'),
                   dict(hubRollbackTag=..., pingvinRollbackTag=...)]  # rollout id but no tag keys
        for change in corrupt:
            with self.subTest(change=change):
                self.write_snapshot(**change)
                for action in (lambda: self.pet.cleanup_rollback_tags(self.backup),
                               lambda: self.pet.restore_services(self.root, self.backup),
                               lambda: self.pet.settle_verified(self.root, self.backup, self.ROLLOUT)):
                    with self.assertRaises((RuntimeError, ValueError)):
                        action()
                (self.backup / 'prev-images.json').write_text(json.dumps(good))
        self.assertEqual([c for c in d.mutations() if c[2:4] == ['image', 'rm'] or c[-1] == d.HUB], [])
        self.assertEqual(d.tags[other], self.OLD_HUB)
        with self.assertRaisesRegex(RuntimeError, 'belongs to another rollout'):
            self.pet.cleanup_rollback_tags(self.backup, 'ci-other-rollout')
        # Drift: our tag now points to another image. Report it, do not delete it.
        self.release_new_images()
        d.tags[self.tag('hub')] = self.NEW_HUB
        with self.assertRaisesRegex(RuntimeError, 'cleanup incomplete'):
            self.pet.cleanup_rollback_tags(self.backup)
        self.assertIn('points to another image', self.printed())
        self.assertEqual(d.tags[self.tag('hub')], self.NEW_HUB)
        self.assertNotIn(self.tag('pingvin'), d.tags, 'the untouched pin is still cleaned')

    def test_second_service_failure_leaves_first_production_tag_untouched(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        for mutate in (lambda: d.tags.pop(self.tag('pingvin')), lambda: d.tags.__setitem__(self.tag('hub'), self.NEW_HUB)):
            with self.subTest(mutate=mutate):
                mutate()
                d.gc()
                with self.assertRaisesRegex(RuntimeError, 'keep the snapshot'):
                    self.pet.restore_services(self.root, self.backup)
                self.assertEqual((d.tags[d.HUB], d.tags[d.PINGVIN]), (self.NEW_HUB, self.NEW_PINGVIN))
                self.assertEqual(d.containers['home-family-hub'][0], self.NEW_HUB)
                self.assertFalse(any(c[2] == 'tag' and c[-1] in (d.HUB, d.PINGVIN) for c in d.log))
                self.assertTrue((self.backup / 'prev-images.json').exists())

    def test_inspect_success_without_an_image_id_is_an_error(self):
        d = self.docker
        d.faults['image inspect', self.tag('hub')] = (0, '\n', '')
        with self.assertRaisesRegex(RuntimeError, 'Unexpected docker image inspect output'):
            self.pet.snapshot_images(self.root, self.backup)  # not mistaken for "absent"
        self.assertEqual(d.mutations(), [])
        d.faults.clear()
        self.pet.snapshot_images(self.root, self.backup)
        d.faults['image inspect', self.tag('pingvin')] = (0, '', '')
        with self.assertRaisesRegex(RuntimeError, 'cleanup incomplete'):
            self.pet.cleanup_rollback_tags(self.backup)
        self.assertIn(self.tag('pingvin'), d.tags)
        self.assertNotIn(self.tag('hub'), d.tags)

    def test_tag_failure_refuses_snapshot_and_removes_partial_pins(self):
        d = self.docker
        d.faults['tag', self.tag('pingvin')] = 'Error response from daemon: write failed'
        with self.assertRaisesRegex(RuntimeError, 'Cannot pin the pingvin-share rollback image'):
            self.pet.snapshot_images(self.root, self.backup)
        self.assertFalse((self.backup / 'prev-images.json').exists())
        self.assertEqual(d.temporary_tags(), [], 'hub pin from the aborted snapshot was removed')
        self.assertEqual((d.tags[d.HUB], d.tags[d.PINGVIN]), (self.OLD_HUB, self.OLD_PINGVIN))

    def test_rollback_tag_name_is_valid_docker_tag_and_bound_to_rollout(self):
        p = self.pet
        self.assertEqual(p.rollback_suffix('hub', self.ROLLOUT), 'rollback-hub-' + self.ROLLOUT)
        tag_re = re.compile(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}')
        a, b = p.rollback_suffix('hub', 'manual/2027 01:02'), p.rollback_suffix('hub', 'manual-2027-01-02')
        self.assertTrue(tag_re.fullmatch(a) and tag_re.fullmatch(b))
        self.assertNotEqual(a, b, 'sanitizing must not merge distinct rollouts')
        long_hub, long_pingvin = p.rollback_suffix('hub', 'x' * 300), p.rollback_suffix('pingvin', 'x' * 300)
        self.assertTrue(tag_re.fullmatch(long_hub) and len(long_hub) <= 128)
        self.assertNotEqual(long_hub, long_pingvin)
        for bad in ('', '  ', None):
            with self.assertRaisesRegex(ValueError, 'Missing rollout id'):
                p.rollback_suffix('hub', bad)
        # One fixed repository, whatever image variant or registry the service runs.
        self.assertEqual(p.rollback_ref('hub', self.ROLLOUT), self.tag('hub'))
        self.assertEqual(p.rollback_ref('pingvin', 'manual/2027 01:02'),
                         'mikan-hub-deploy-managed:' + p.rollback_suffix('pingvin', 'manual/2027 01:02'))
        with self.assertRaisesRegex(ValueError, 'does not match'):
            p.snapshot_images(self.root, self.backup, 'other-rollout')
        with self.assertRaisesRegex(ValueError, 'Missing rollout id'):
            p.snapshot_images(self.root, self.root)
        self.assertEqual(self.docker.mutations(), [])

    def test_rollback_tag_cleanup_failure_keeps_snapshot_and_retries(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup)
        self.release_new_images()
        self.pet.restore_services(self.root, self.backup)
        d.faults['image rm', self.tag('hub')] = 'Error response from daemon: busy'
        with self.assertRaisesRegex(RuntimeError, 'cleanup incomplete'):
            self.pet.cleanup_rollback_tags(self.backup)
        self.assertEqual(d.temporary_tags(), [self.tag('hub')])
        self.assertIn('could not remove temporary tag ' + self.tag('hub'), self.printed())
        d.faults.clear()
        self.pet.cleanup_rollback_tags(self.backup)
        self.assertEqual(d.temporary_tags(), [])

    def test_manual_deploy_promotion_settles_via_cli(self):
        d = self.docker
        self.pet.snapshot_images(self.root, self.backup, self.ROLLOUT)
        self.release_new_images()
        with mock.patch.object(Path, 'cwd', return_value=self.root):
            self.pet.main('settle-verified', str(self.backup), self.ROLLOUT)
            self.pet.main('settle-verified', str(self.backup), self.ROLLOUT)  # idempotent
            with self.assertRaisesRegex(RuntimeError, 'belongs to another rollout'):
                self.pet.main('settle-verified', str(self.backup), 'ci-other-rollout')
            self.pet.main('retire-old-tags')
        self.assertEqual(self.record()['keptTags']['hub'], {'tag': self.tag('hub'), 'imageId': self.OLD_HUB})
        self.assertEqual(d.tags[self.tag('hub')], self.OLD_HUB)
        self.assertEqual(d.tags[d.HUB], self.NEW_HUB)
        deploy = Path(REPO_ROOT, 'scripts/deploy.sh').read_text(encoding='utf-8')
        self.assertIn('snapshot-images "$BACKUP_DIR" "$ROLLOUT_ID"', deploy)
        promote = deploy[deploy.index("<< 'REMOTE_PROMOTE'"):]
        self.assertIn('settle-verified "${BACKUP_DIR}" "${ROLLOUT_ID}"', promote)
        self.assertIn('not in ("pending", "verified")', promote)
        self.assertNotIn('cleanup-rollback-tags', promote, 'promotion never removes rollback tags directly')


class Gate6ScriptTest(unittest.TestCase):
    """Gate 6 must name the failing probe and keep its exit code, so CI always rolls back."""

    def setUp(self):
        self.bash = load_module('scripts/ci-deploy-to-vm.py', 'ci_deploy').resolve_bash_bin()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.repo, self.opt = base / 'repo', base / 'opt'
        for d in (self.repo / 'scripts', self.opt / 'scripts'):
            d.mkdir(parents=True)
        shutil.copyfile(Path(REPO_ROOT, 'scripts/gate6.sh'), self.repo / 'scripts/gate6.sh')
        self.marker = base / 'private-ran'

        def script(path, body):
            path.write_bytes(('#!/usr/bin/env bash\n' + body + '\n').encode())
            path.chmod(0o755)
        script(self.repo / 'scripts/smoke-test.sh', 'exit "${PUBLIC_RC:-0}"')
        self.private = self.opt / 'scripts/smoke-test-private.sh'
        script(self.private, f'touch "{self.marker.as_posix()}"; exit "${{PRIVATE_RC:-0}}"')
        # Fake ssh (runs the host command locally) and host python3, as functions loaded by
        # every bash process: Git Bash's launcher puts its own /usr/bin ahead of any PATH stub.
        self.stubs = base / 'stubs.sh'
        self.stubs.write_bytes((
            'ssh() { local cmd="${@: -1}" json="${SMOKE_JSON-}"\n'
            '  [ -n "$json" ] || json=\'{"ENABLE_IMMICH":"false","ENABLE_ARTIFACT_HOST":"false",'
            '"APP_URL":"https://hub.example.test","PHOTOS_PUBLIC_URL":""}\'\n'
            '  case "$cmd" in *smoke-env*) printf \'%s\' "$json";; *) bash -c "$cmd";; esac; }\n'
            'python3() { if [ "$2" = scripts/pet_runtime.py ]; then return "${VERIFY_RC:-0}"; fi; "$REAL_PY" "$@"; }\n'
        ).encode())

    def gate6(self, **env):
        full = dict(os.environ, REAL_PY=Path(sys.executable).as_posix(), BASH_ENV=self.stubs.as_posix(), **env)
        for key in ('RELAY_URL', 'PHOTOS_URL'):
            full.pop(key, None)
        proc = subprocess.run([self.bash, (self.repo / 'scripts/gate6.sh').as_posix(), 'fixture-host',
                               self.opt.as_posix(), '-o', 'BatchMode=yes'],
                              env=full, capture_output=True, text=True, timeout=60)
        return proc.returncode, proc.stderr

    def test_each_probe_failure_is_named_and_keeps_its_exit_code(self):
        rc, err = self.gate6()
        self.assertEqual(rc, 0, err)
        self.assertNotIn('ERROR', err)
        self.assertTrue(self.marker.exists())
        self.marker.unlink()
        rc, err = self.gate6(PRIVATE_RC='7')
        self.assertEqual(rc, 7)
        self.assertIn('private host probe scripts/smoke-test-private.sh failed (exit 7)', err)
        self.assertIn('must be rolled back', err)
        self.marker.unlink()
        rc, err = self.gate6(VERIFY_RC='3')
        self.assertEqual(rc, 3)
        self.assertIn('scripts/pet_runtime.py verify failed (exit 3)', err)
        self.assertFalse(self.marker.exists(), 'private probe must not run after a failed verify')
        rc, err = self.gate6(PUBLIC_RC='5')
        self.assertEqual(rc, 5)
        self.assertIn('public smoke test (scripts/smoke-test.sh) failed (exit 5)', err)
        self.assertFalse(self.marker.exists())

    def test_unreadable_smoke_settings_fail_setup_loudly(self):
        for smoke, field in (('not json', 'ENABLE_IMMICH'),
                             ('{"ENABLE_IMMICH":"false","ENABLE_ARTIFACT_HOST":"false","PHOTOS_PUBLIC_URL":""}', 'APP_URL')):
            with self.subTest(field=field):
                rc, err = self.gate6(SMOKE_JSON=smoke)
                self.assertNotEqual(rc, 0)
                self.assertIn(f'Gate 6 setup (parsing {field} from the host smoke settings) failed', err)
                self.assertFalse(self.marker.exists())

    @unittest.skipIf(os.name == 'nt', 'Git Bash treats every *.sh file as executable')
    def test_non_executable_private_probe_is_reported_not_silently_skipped(self):
        self.private.chmod(0o644)
        rc, err = self.gate6()
        self.assertEqual(rc, 0)
        self.assertIn('skipped scripts/smoke-test-private.sh: present but not executable', err)
        self.assertFalse(self.marker.exists())


class RollbackBoundaryTest(unittest.TestCase):
    def setUp(self):
        self.ci = load_module('scripts/ci-deploy-to-vm.py', 'ci_deploy')
        self.pet = load_module('scripts/pet_runtime.py', 'pet_runtime')
        self.helpers = load_module('scripts/deploy_helpers.py', 'deploy_helpers')

    def run_payload(self, script, root):
        # Execute the actual embedded payload locally with a fake lease and Docker.
        data = dict(optDir=str(root), candDir=str(root / 'candidate'), lockPath='test', lockToken='test',
                    rolloutId='unit', pending=dict(rolloutId='unit', deployState='pending'))
        arg = base64.b64encode(json.dumps(data).encode()).decode()
        code = script.replace(self.ci.REMOTE_VERIFY_LOCK_FUNC, '')
        with mock.patch.dict(sys.modules, pet_runtime=self.pet, deploy_helpers=self.helpers), \
                mock.patch.object(sys, 'argv', ['test', arg]), mock.patch.object(sys, 'path', sys.path.copy()), \
                mock.patch.object(subprocess, 'run', return_value=SimpleNamespace(returncode=0, stdout='[{}]')), \
                mock.patch.object(subprocess, 'check_output', return_value=''):
            exec(code, {'_verify_vm_lock': mock.Mock(), '_fsync_dir': mock.Mock()})

    def test_gate6_removes_pending_only_after_verified_restore(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            state = root / '.last-deployed-commit.json'
            state.write_text(json.dumps(dict(deployState='pending', rolloutId='unit', lastVerified=None)))
            backup = root / '.deploy-rollback-unit'
            backup.mkdir()
            (backup / 'pet-state').write_text('off')
            (backup / 'prev-images.json').write_text(json.dumps(dict(hubImageId='', hubImageTag='', pingvinImageId='', pingvinImageTag='')))
            with mock.patch.object(self.pet, 'verify_restore', side_effect=RuntimeError('mismatch')):
                with self.assertRaisesRegex(RuntimeError, 'mismatch'):
                    self.run_payload(self.ci.REMOTE_ROLLBACK_ROLLOUT_SCRIPT, root)
            self.assertTrue(state.exists() and backup.exists())
            self.run_payload(self.ci.REMOTE_ROLLBACK_ROLLOUT_SCRIPT, root)
            self.assertFalse(state.exists())
            self.assertFalse(backup.exists())

    def test_state_write_failure_restores_live_files(self):
        with tempfile.TemporaryDirectory() as td, ExitStack() as stack:
            root = Path(td).resolve()
            cand = root / 'candidate'
            cand.mkdir()
            (root / '.env').write_text('APP_DOMAIN=hub.example.test\nACME_EMAIL=admin@example.test\n')
            for f in ('Caddyfile', 'docker-compose.yml'):
                (root / f).write_text('old')
                (cand / f).write_text('new')
            for name in ('evaluate_caddy_recreate_requirement', 'verify_container_caddy_manifest', 'verify_caddy_live_routes'):
                stack.enter_context(mock.patch.object(self.helpers, name, return_value={}))
            stack.enter_context(mock.patch.object(self.pet, 'verify'))
            stack.enter_context(mock.patch.object(os, 'replace', side_effect=OSError('state write failed')))
            restored = stack.enter_context(mock.patch.object(self.pet, 'restore_services', wraps=self.pet.restore_services))
            with self.assertRaisesRegex(OSError, 'state write failed'):
                self.run_payload(self.ci.REMOTE_ROLLOUT_SCRIPT, root)
            restored.assert_called_once()
            self.assertEqual((root / 'Caddyfile').read_text(), 'old')
            self.assertFalse((root / '.last-deployed-commit.json').exists())

    def test_live_verify_failure_rolls_back_before_pending(self):
        with tempfile.TemporaryDirectory() as td, ExitStack() as stack:
            root = Path(td).resolve()
            cand = root / 'candidate'
            cand.mkdir()
            (root / '.env').write_text('APP_DOMAIN=hub.example.test\nACME_EMAIL=admin@example.test\n')
            for name in ('Caddyfile', 'docker-compose.yml'):
                (root / name).write_text('old')
                (cand / name).write_text('new')
            stack.enter_context(mock.patch.object(self.helpers, 'evaluate_caddy_recreate_requirement', return_value={}))
            stack.enter_context(mock.patch.object(self.pet, 'verify', side_effect=RuntimeError('pet readiness')))
            restore = stack.enter_context(mock.patch.object(self.pet, 'restore_services', wraps=self.pet.restore_services))
            with self.assertRaisesRegex(RuntimeError, 'pet readiness'):
                self.run_payload(self.ci.REMOTE_ROLLOUT_SCRIPT, root)
            restore.assert_called_once()
            self.assertEqual((root / 'docker-compose.yml').read_text(), 'old')
            self.assertFalse((root / '.last-deployed-commit.json').exists())

    def test_gate6_rechecks_under_lock_and_never_promotes_failed_runtime(self):
        ci = self.ci
        args = SimpleNamespace(github_sha='a' * 40, rollout_id='unit', remote_opt_dir='test',
                               ssh_target='fixture', ssh_opts='-T', local_test_dir='')
        cur = dict(gitSha=args.github_sha, rolloutId='unit', deployState='pending')
        with mock.patch.object(ci, 'RemoteSshDeployLock', autospec=True) as lease, \
                mock.patch.object(ci, 'read_last_deployed_state_remote', return_value=cur), \
                mock.patch.object(ci, 'write_last_deployed_state_remote') as write, \
                mock.patch.object(ci, 'rollback_locked') as rollback, mock.patch('builtins.print') as log, \
                mock.patch.object(subprocess, 'run', side_effect=subprocess.CalledProcessError(11, 'verify')) as run:
            lease.return_value.__enter__.return_value = lease.return_value
            with self.assertRaises(subprocess.CalledProcessError):
                ci.mark_deploy_verified(args)
            self.assertIn('scripts/pet_runtime.py verify', run.call_args.args[0][-1])
            rollback.assert_called_once_with('fixture', ['-T'], 'test', 'unit', lease.return_value)
            write.assert_not_called()
            log.assert_not_called()
            cur['rolloutId'] = 'other'
            with self.assertRaisesRegex(RuntimeError, 'rolloutId'):
                ci.mark_deploy_verified(args)
            self.assertEqual(run.call_count, 1)
            self.assertEqual(rollback.call_count, 1)
            write.assert_not_called()

    def test_business_probe_failures_rollback_and_only_success_runs_cleanup(self):
        ci, pet = self.ci, self.pet
        args = SimpleNamespace(github_sha='a'*40, rollout_id='unit', remote_opt_dir='test',
                               ssh_target='fixture', ssh_opts='-T', local_test_dir='')
        pending = dict(gitSha=args.github_sha, rolloutId='unit', deployState='pending')
        for rc in (15, 16, 17, 'disk', 0):
            with self.subTest(rc=rc), ExitStack() as stack:
                def patch(obj, name, **kw):
                    return stack.enter_context(mock.patch.object(obj, name, **kw))
                lock = patch(ci, 'RemoteSshDeployLock', autospec=True).return_value
                lock.token, lock.lock_path = 'test', 'test'
                lock.__enter__.return_value = lock
                patch(ci, 'read_last_deployed_state_remote', return_value=pending)
                events = []
                patch(ci, 'write_last_deployed_state_remote', side_effect=lambda *a, **kw: events.append(a[3]['deployState']))
                rollback = patch(ci, 'rollback_locked')
                patch(pet, 'runtime_settings', return_value=('off', 'azure', 'on'))
                patch(shutil, 'disk_usage', return_value=(10**10, 0, 1 if rc == 'disk' else 5*10**9))
                def dispatch(cmd, **kw):
                    if cmd[:2] == pet.DOCKER:
                        return SimpleNamespace(returncode=rc)
                    if cmd[-1].startswith('test -f '):
                        self.assertTrue(cmd[-1].endswith('/.deploy-rollback-unit/prev-images.json'))
                        events.append('snapshot')
                    elif 'scripts/pet_runtime.py verify' in cmd[-1]:
                        events.append('verify')
                        try:
                            pet.verify(Path('.'))
                        except RuntimeError:
                            raise subprocess.CalledProcessError(1, 'verify') from None
                    else:
                        envelope = json.loads(kw['input'])
                        self.assertIn('cleanup_verified(root,', envelope['script'])
                        self.assertEqual(json.loads(envelope['data'])['gitSha'], args.github_sha)
                        events.append('cleanup')
                    return SimpleNamespace(returncode=0)
                patch(subprocess, 'run', side_effect=dispatch)
                if rc:
                    with self.assertRaises(subprocess.CalledProcessError):
                        ci.mark_deploy_verified(args)
                    rollback.assert_called_once_with('fixture', ['-T'], 'test', 'unit', lock)
                    self.assertEqual(events, ['verify'])
                else:
                    self.assertEqual(ci.mark_deploy_verified(args), 0)
                    rollback.assert_not_called()
                    self.assertEqual(events, ['verify', 'snapshot', 'verified', 'verified', 'cleanup'])

    def test_android_and_journal_failures_rollback_only_own_pending_under_same_lock(self):
        ci = self.ci
        sha = 'a' * 40
        args = SimpleNamespace(repo=REPO_ROOT, github_sha=sha, local_test_dir='', remote_opt_dir='test',
                               ssh_target='fixture', ssh_opts='-T', android_share_id='test', pingvin_db='',
                               pingvin_uploads_dir='', git_remote='origin', main_ref='main', android_ci_result='success',
                               android_ci_sha=sha, rollout_id='unit', skip_android_release=False, recreate_caddy=False)
        for release, rid in ((True, 'unit'), (False, 'unit'), (False, 'other')):
            with self.subTest(release=release, rid=rid), ExitStack() as stack:
                def patch(obj, name, **kw):
                    return stack.enter_context(mock.patch.object(obj, name, **kw))
                lock = patch(ci, 'RemoteSshDeployLock', autospec=True).return_value
                lock.token, lock.lock_path = 'test', 'test'
                patch(subprocess, 'check_output', return_value=sha)
                patch(ci, 'query_remote_main_sha', return_value=sha)
                active = dict(rolloutId=rid, gitSha=sha, deployState='pending')
                patch(ci, 'read_last_deployed_state_remote', side_effect=[None, active])
                patch(ci, 'run_detect_android_changes', return_value={'android_changed': str(release).lower()})
                patch(ci, 'read_gradle_version_code', return_value=1)
                patch(ci, 'resolve_bash_bin', return_value='bash')
                patch(ci, 'sync_and_rollout_remote')
                publish = patch(subprocess, 'run', side_effect=RuntimeError('publish failed'))
                journal = patch(ci, 'reconcile_pending_android_journal_remote', side_effect=RuntimeError('journal failed'))
                rollback = patch(ci, 'rollback_locked')
                with self.assertRaisesRegex(RuntimeError, 'publish failed' if release else 'journal failed'):
                    ci.run_locked_deploy(args)
                self.assertEqual((publish.called, journal.called), (release, not release))
                if rid == 'unit':
                    rollback.assert_called_once_with('fixture', ['-T'], 'test', rid, lock)
                else:
                    rollback.assert_not_called()


if __name__ == "__main__":
    unittest.main()
