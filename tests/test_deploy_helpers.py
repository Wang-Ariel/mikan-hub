#!/usr/bin/env python3
"""Unit tests for scripts/deploy_helpers.py and Pingvin SHA-256 manifest integrity."""
import base64
import importlib.util
from contextlib import ExitStack
from types import SimpleNamespace
import json
import os
import re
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
        self.assertEqual(env_map["APP_NAME"], "Orange Hub")
        self.assertEqual(env_map["APP_DESCRIPTION"], "Private file sharing, hosted pages, and cloud photo hub")
        self.assertEqual(env_map["APP_DOMAIN"], "hub.example.com")
        self.assertEqual(env_map["ENABLE_IMMICH"], "false")
        self.assertEqual(env_map["ENABLE_ARTIFACT_HOST"], "false")

        # Also test sanitized private-shape env with export prefix and quotes
        parsed = self.dh.parse_compose_env_text(
            'APP_DOMAIN=hub.example.test\n'
            'APP_NAME=Orange Hub\n'
            'export ACME_EMAIL="admin@example.test"\n'
            "CADDY_EXTRA_REQUIRED_TOKENS='tok-a,tok-b'\n"
        )
        self.assertEqual(parsed["APP_NAME"], "Orange Hub")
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
        self.assertEqual(len(self.apply_mod.EXPECTED_UPSTREAM_SHA256), 12)
        for p, digest in self.apply_mod.EXPECTED_UPSTREAM_SHA256.items():
            self.assertRegex(digest, r"^[0-9a-f]{64}$", f"Invalid SHA-256 length/format for {p}")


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
                    if before:
                        (root / p.ACTIVE / p.PET).mkdir(parents=True)
                        (root / p.ACTIVE / p.PET / 'compose.yml').write_text('old')
                    if after:
                        (root / '.pet-review-enabled').write_text('true')
                    mount = str(root / '.pet-models') + ':false' if before else ''
                    with mock.patch.object(subprocess, 'check_output', return_value=mount), mock.patch.object(p, 'check_models') as check:
                        p.prepare(root, cand, backup, 'true')
                        self.assertEqual(check.call_count, int(after))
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
                def output(cmd, **kw):
                    if 'ps' in cmd:
                        return running
                    return 'old:true' if 'Running' in cmd[-2] else 'old old:local'
                with mock.patch.object(subprocess, 'check_output', side_effect=output), mock.patch.object(subprocess, 'run') as run:
                    p.snapshot_images(root, backup)
                    p.restore_services(root, backup)
                    starts = [call.args[0] for call in run.call_args_list if 'up' in call.args[0]]
                    self.assertEqual(len(starts), int(bool(running)))
                    if running:
                        self.assertEqual(starts[0][-1], running.removeprefix('home-'))
                        self.assertIn('--no-deps', starts[0])
                    (root / '.pet-review-enabled').write_text('true')
                    with self.assertRaisesRegex(RuntimeError, 'rollback images'):
                        p.snapshot_images(root, backup)
                with mock.patch.object(subprocess, 'check_output', side_effect=subprocess.CalledProcessError(1, 'ps')):
                    with self.assertRaises(subprocess.CalledProcessError):
                        p.snapshot_images(root, backup)

    def test_verify_restore_rejects_drift_stopped_and_incomplete(self):
        p = self.pet
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / '.pet-review-enabled').write_text('true')
            snap = root / 'prev-images.json'
            meta = dict(hubImageId='h', hubImageTag='hub:local', pingvinImageId='p', pingvinImageTag='share:local')
            snap.write_text(json.dumps(meta))
            with mock.patch.object(subprocess, 'check_output', side_effect=['', 'h:true', 'p:true']):
                p.verify_restore(root, root)
            for values in (['unexpected:true'], ['', 'other:true'], ['', 'h:false'], ['', 'h:true', 'p:false']):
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
            stack.enter_context(mock.patch.object(os, 'replace', side_effect=OSError('state write failed')))
            restored = stack.enter_context(mock.patch.object(self.pet, 'restore_services', wraps=self.pet.restore_services))
            with self.assertRaisesRegex(OSError, 'state write failed'):
                self.run_payload(self.ci.REMOTE_ROLLOUT_SCRIPT, root)
            restored.assert_called_once()
            self.assertEqual((root / 'Caddyfile').read_text(), 'old')
            self.assertFalse((root / '.last-deployed-commit.json').exists())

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
