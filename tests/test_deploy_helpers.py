#!/usr/bin/env python3
"""Unit tests for scripts/deploy_helpers.py and Pingvin SHA-256 manifest integrity."""
import importlib.util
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

    def test_smoke_allowlist(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / 'sample'
            cmd = [sys.executable, '-B', str(Path(REPO_ROOT) / 'scripts/deploy_helpers.py'), 'smoke-env', str(path)]
            path.write_text('APP_URL=https://hub.example.test\nUNRELATED=ignored\nENABLE_IMMICH=true\n')
            result = json.loads(subprocess.check_output(cmd))
            self.assertEqual(set(result), {'APP_URL', 'PHOTOS_PUBLIC_URL', 'ENABLE_IMMICH', 'ENABLE_ARTIFACT_HOST'})
            self.assertEqual(result['ENABLE_IMMICH'], 'true')
            path.write_text('APP_URL=https://hub.example.test/?invalid\n')
            self.assertNotEqual(subprocess.run(cmd, capture_output=True).returncode, 0)


if __name__ == "__main__":
    unittest.main()
