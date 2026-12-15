#!/usr/bin/env python3
"""Shared Compose-compatible deployment & Caddy verification helpers for Orange Hub.

Used by both scripts/deploy.sh and scripts/ci-deploy-to-vm.py so manual and Auto-CD
rollouts share one exact implementation for:
  - Compose-compatible .env parsing (supports unquoted multi-word values like APP_NAME=Orange Hub)
  - Flag-to-managed-Caddy-fragment parity enforcement (while preserving unrelated private fragments)
  - Complete imported Caddy configuration SHA-256 manifest verification (Caddyfile + site-addons + conf.d)
  - Running Caddy container mount + 4-variable environment drift detection (explicit maintenance window guard)
  - Structured Caddy Admin /config/ JSON route verification (effective host, path/path_regexp matchers,
    ordered handler chains including forward_auth before reverse_proxy, SSE flush_interval, Artifact
    enabled/disabled precedence, and fail-closed private route manifest checks)
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys

CADDY_REQUIRED_ENV_KEYS = ("APP_DOMAIN", "ACME_EMAIL", "PHOTOS_DOMAIN", "ARTIFACT_HOST_UPSTREAM")
CADDY_REQUIRED_MOUNT_TARGETS = ("/etc/caddy/Caddyfile", "/etc/caddy/conf.d", "/etc/caddy/site-addons")


def parse_compose_env_text(text: str) -> dict:
    """Parse a Docker Compose .env file without shell evaluation.

    Handles unquoted multi-word values (e.g. APP_NAME=Orange Hub), optional leading
    `export `, single/double quoted values, blank lines, and `#` comment lines.
    """
    env_map = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", key):
            continue
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            quote = val[0]
            inner = val[1:-1]
            if quote == '"':
                inner = inner.replace('\\"', '"').replace("\\n", "\n").replace("\\\\", "\\")
            val = inner
        env_map[key] = val
    return env_map


def parse_compose_env_file(path: str) -> dict:
    if not os.path.isfile(path):
        raise ValueError(f"Missing required host .env file: {path}")
    with open(path, "r", encoding="utf-8") as f:
        return parse_compose_env_text(f.read())


FEATURE_FLAGS = ('ENABLE_IMMICH', 'ENABLE_ARTIFACT_HOST')


def feature_flag(env_map: dict, key: str) -> str:
    value = (env_map.get(key) or 'false').strip().lower() or 'false'
    if key not in FEATURE_FLAGS or value not in ('true', 'false'):
        raise ValueError('Invalid feature flag')
    return value


def check_managed_caddy_fragments(deploy_dir: str, env_map: dict) -> None:
    """Require an exact match between ENABLE_IMMICH / ENABLE_ARTIFACT_HOST and managed fragments.

    Unrelated private fragments in caddy-conf.d/ or caddy-site-addons/ are never touched or rejected.
    """
    app_domain = (env_map.get("APP_DOMAIN") or "").strip().lower()
    acme_email = (env_map.get("ACME_EMAIL") or "").strip()
    if not app_domain or not acme_email:
        raise ValueError("Host .env must define non-empty APP_DOMAIN and ACME_EMAIL")

    enable_immich = feature_flag(env_map, 'ENABLE_IMMICH') == 'true'
    photos_domain = (env_map.get("PHOTOS_DOMAIN") or "").strip().lower()
    photos_public_url = (env_map.get("PHOTOS_PUBLIC_URL") or "").strip()
    immich_frag = os.path.join(deploy_dir, "caddy-conf.d", "immich.caddy")

    if enable_immich:
        if not photos_domain or not photos_public_url:
            raise ValueError("ENABLE_IMMICH=true requires both PHOTOS_DOMAIN and PHOTOS_PUBLIC_URL in .env")
        if not os.path.isfile(immich_frag):
            raise ValueError(
                f"ENABLE_IMMICH=true requires managed Caddy fragment {immich_frag} "
                "(copy from caddy/templates/immich.caddy.template)"
            )
    else:
        if os.path.exists(immich_frag):
            raise ValueError(
                f"ENABLE_IMMICH=false but stale managed fragment exists at {immich_frag}; "
                "remove it or set ENABLE_IMMICH=true before rollout"
            )

    enable_artifact = feature_flag(env_map, 'ENABLE_ARTIFACT_HOST') == 'true'
    artifact_frag = os.path.join(deploy_dir, "caddy-site-addons", "artifact-host.caddy")
    if enable_artifact:
        if not os.path.isfile(artifact_frag):
            raise ValueError(
                f"ENABLE_ARTIFACT_HOST=true requires managed Caddy fragment {artifact_frag} "
                "(copy from caddy/templates/artifact-host.caddy.template)"
            )
    else:
        if os.path.exists(artifact_frag):
            raise ValueError(
                f"ENABLE_ARTIFACT_HOST=false but stale managed fragment exists at {artifact_frag}; "
                "remove it or set ENABLE_ARTIFACT_HOST=true before rollout"
            )


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def compute_host_caddy_manifest(deploy_dir: str) -> dict:
    """Return {container_path: sha256} for Caddyfile + every imported *.caddy fragment."""
    manifest = {}
    main_cf = os.path.join(deploy_dir, "Caddyfile")
    if not os.path.isfile(main_cf):
        raise ValueError(f"Missing {main_cf}")
    with open(main_cf, "rb") as f:
        manifest["/etc/caddy/Caddyfile"] = _sha256_bytes(f.read())

    for host_sub, ctr_sub in (
        ("caddy-site-addons", "/etc/caddy/site-addons"),
        ("caddy-conf.d", "/etc/caddy/conf.d"),
    ):
        dpath = os.path.join(deploy_dir, host_sub)
        if not os.path.isdir(dpath):
            continue
        for name in sorted(os.listdir(dpath)):
            if not name.endswith(".caddy"):
                continue
            fp = os.path.join(dpath, name)
            if os.path.isfile(fp):
                with open(fp, "rb") as f:
                    manifest[f"{ctr_sub}/{name}"] = _sha256_bytes(f.read())
    return manifest


def verify_container_caddy_manifest(deploy_dir: str, container_name: str = "home-caddy") -> dict:
    """Verify SHA-256 of main Caddyfile AND every imported *.caddy file inside the running container."""
    host_manifest = compute_host_caddy_manifest(deploy_dir)
    ctr_manifest = {}
    for ctr_path, expected_sha in host_manifest.items():
        proc = subprocess.run(
            ["sudo", "docker", "exec", container_name, "cat", ctr_path],
            stdin=subprocess.DEVNULL,
            capture_output=True,
        )
        if proc.returncode != 0:
            raise ValueError(f"Failed reading {ctr_path} from {container_name}")
        actual_sha = _sha256_bytes(proc.stdout)
        ctr_manifest[ctr_path] = actual_sha
        if actual_sha != expected_sha:
            raise ValueError(
                f"Caddy config hash mismatch for {ctr_path}: "
                f"host={expected_sha[:12]} container={actual_sha[:12]}"
            )
    # Also ensure the container does not contain extra unexpected *.caddy files absent from host
    for ctr_sub in ("/etc/caddy/site-addons", "/etc/caddy/conf.d"):
        ls_proc = subprocess.run(
            ["sudo", "docker", "exec", container_name, "sh", "-c", f"ls -1 {ctr_sub}/*.caddy 2>/dev/null || true"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
        )
        if ls_proc.returncode == 0:
            for line in ls_proc.stdout.splitlines():
                p = line.strip()
                if p and p not in host_manifest:
                    raise ValueError(f"Unexpected extra Caddy fragment inside container: {p}")
    return host_manifest


def evaluate_caddy_recreate_requirement(inspect_obj: dict, env_map: dict, deploy_dir: str, allow_recreate: bool) -> dict:
    """Compare running Caddy container's mounts and 4-variable environment against candidate.

    Returns {"needRecreate": bool, "reasons": [str]}. Raises ValueError if recreation is required
    but allow_recreate is False (enforcing explicit maintenance-window authorization).
    """
    reasons = []
    if not isinstance(inspect_obj, dict) or not inspect_obj:
        reasons.append("home-caddy container not running")
    else:
        mounts = inspect_obj.get("Mounts") or []
        mount_by_dest = {}
        for m in mounts:
            dest = str(m.get("Destination") or "").rstrip("/")
            src = str(m.get("Source") or "").rstrip("/")
            mount_by_dest[dest] = src

        canon_deploy = os.path.realpath(deploy_dir).rstrip("/")
        expected_mounts = {
            "/etc/caddy/Caddyfile": f"{canon_deploy}/Caddyfile",
            "/etc/caddy/conf.d": f"{canon_deploy}/caddy-conf.d",
            "/etc/caddy/site-addons": f"{canon_deploy}/caddy-site-addons",
        }
        for dest, exp_src in expected_mounts.items():
            cur_src = mount_by_dest.get(dest)
            if not cur_src:
                reasons.append(f"missing mount {dest}")
            elif os.path.realpath(cur_src).rstrip("/") != exp_src and cur_src != exp_src:
                reasons.append(f"mount source drift for {dest}")

        env_list = (inspect_obj.get("Config") or {}).get("Env") or []
        cur_env = {}
        for item in env_list:
            if "=" in item:
                k, v = item.split("=", 1)
                cur_env[k] = v

        desired_env = {
            "APP_DOMAIN": (env_map.get("APP_DOMAIN") or "").strip(),
            "ACME_EMAIL": (env_map.get("ACME_EMAIL") or "").strip(),
            "PHOTOS_DOMAIN": (env_map.get("PHOTOS_DOMAIN") or "").strip(),
            "ARTIFACT_HOST_UPSTREAM": (env_map.get("ARTIFACT_HOST_UPSTREAM") or "artifact-host:4100").strip()
            or "artifact-host:4100",
        }
        for k, desired_val in desired_env.items():
            if cur_env.get(k, "") != desired_val:
                reasons.append(f"env drift for {k}")

    need_recreate = bool(reasons) or bool(allow_recreate)
    if reasons and not allow_recreate:
        raise ValueError(
            "Caddy container requires recreation ("
            + ", ".join(reasons)
            + "); pass --recreate-caddy during an authorized maintenance window"
        )
    return {"needRecreate": need_recreate, "reasons": reasons}


def _extract_effective_routes(cfg: dict) -> list:
    """Flatten Caddy HTTP server routes in exact evaluation order.

    Each returned item represents one ordered route leaf:
      {
        "order": int,
        "hosts": [str],          # lowercase host matchers inherited/declared (or ["*"])
        "paths": [str],          # combined path matchers
        "path_regexps": [str],   # combined path_regexp patterns
        "handlers": [dict],      # ordered terminal/middleware handlers on this route
      }
    """
    servers = (cfg.get("apps") or {}).get("http", {}).get("servers") or {}
    leaves = []

    def walk(routes, inh_hosts, inh_paths, inh_regexps):
        for r in routes or []:
            hosts = list(inh_hosts)
            paths = list(inh_paths)
            regexps = list(inh_regexps)
            for m in r.get("match") or []:
                if "host" in m and isinstance(m["host"], list):
                    hosts = [str(h).lower() for h in m["host"]]
                if "path" in m and isinstance(m["path"], list):
                    paths = paths + [str(p) for p in m["path"]]
                if "path_regexp" in m and isinstance(m["path_regexp"], dict):
                    pat = m["path_regexp"].get("pattern")
                    if isinstance(pat, str) and pat:
                        regexps = regexps + [pat]

            handlers = r.get("handle") or []
            # If the route contains a pure wrapper subroute (typical for Caddyfile `handle` blocks),
            # preserve sibling handlers before/after subroutes in exact order!
            flat_handlers = []
            for h in handlers:
                htype = h.get("handler")
                if htype == "subroute":
                    sub_routes = h.get("routes") or []
                    # Check if subroute has nested matchers (a branching subroute) vs flat handle chain
                    has_nested_matchers = any(sr.get("match") for sr in sub_routes)
                    if has_nested_matchers and not flat_handlers:
                        walk(sub_routes, hosts, paths, regexps)
                    else:
                        # Collect inline ordered handlers (e.g., forward_auth subroute + reverse_proxy)
                        flat_handlers.append(h)
                else:
                    flat_handlers.append(h)

            if flat_handlers:
                leaves.append(
                    {
                        "order": len(leaves),
                        "hosts": hosts or ["*"],
                        "paths": paths,
                        "path_regexps": regexps,
                        "handlers": flat_handlers,
                    }
                )

    for srv in servers.values():
        walk(srv.get("routes"), [], [], [])
    return leaves


def _handler_reverse_proxy_dials(handler: dict) -> list:
    if handler.get("handler") == "reverse_proxy":
        return [str(u.get("dial") or "") for u in (handler.get("upstreams") or [])]
    return []


def _handler_contains_forward_auth(handler: dict, dial: str, auth_uri: str) -> bool:
    """Detect Caddy v2 adapted forward_auth (reverse_proxy with handle_response or subroute)."""
    htype = handler.get("handler")
    if htype == "reverse_proxy":
        dials = _handler_reverse_proxy_dials(handler)
        if dial not in dials:
            return False
        rewrite = handler.get("rewrite") or {}
        if rewrite.get("uri") == auth_uri:
            return True
        if handler.get("handle_response"):
            return True
    if htype == "subroute":
        for sr in handler.get("routes") or []:
            for sh in sr.get("handle") or []:
                if _handler_contains_forward_auth(sh, dial, auth_uri):
                    return True
    return False


def _handler_contains_reverse_proxy(handler: dict, dial: str, require_sse: bool = False) -> bool:
    htype = handler.get("handler")
    if htype == "reverse_proxy":
        if dial in _handler_reverse_proxy_dials(handler):
            if require_sse:
                return handler.get("flush_interval") == -1
            return True
        return False
    if htype == "subroute":
        for sr in handler.get("routes") or []:
            for sh in sr.get("handle") or []:
                if _handler_contains_reverse_proxy(sh, dial, require_sse=require_sse):
                    return True
    return False


def _handler_contains_static_status(handler: dict, allowed_codes: set) -> bool:
    htype = handler.get("handler")
    if htype == "static_response":
        code = str(handler.get("status_code") or "").strip()
        return code in allowed_codes
    if htype == "subroute":
        for sr in handler.get("routes") or []:
            for sh in sr.get("handle") or []:
                if _handler_contains_static_status(sh, allowed_codes):
                    return True
    return False


def _route_matches_path(route: dict, sample_path: str) -> bool:
    """Return True if a flattened route's path / path_regexp matchers match sample_path."""
    paths = route.get("paths") or []
    regexps = route.get("path_regexps") or []
    if not paths and not regexps:
        return True
    path_ok = True
    if paths:
        path_ok = False
        for p in paths:
            if p == sample_path:
                path_ok = True
                break
            if "*" in p:
                pat = "^" + re.escape(p).replace(r"\*", ".*") + "$"
                if re.match(pat, sample_path):
                    path_ok = True
                    break
    regex_ok = True
    if regexps:
        regex_ok = False
        for pat in regexps:
            flags = 0
            clean_pat = pat
            if clean_pat.startswith("(?i)"):
                flags |= re.IGNORECASE
                clean_pat = clean_pat[4:]
            try:
                if re.search(clean_pat, sample_path, flags):
                    regex_ok = True
                    break
            except re.error:
                continue
    return path_ok and regex_ok


def _find_first_matching_route(leaves: list, host: str, sample_path: str):
    host_l = host.strip().lower()
    for r in leaves:
        if host_l not in r["hosts"] and "*" not in r["hosts"]:
            continue
        if not _route_matches_path(r, sample_path):
            continue
        # Ignore pure middleware-only routes (e.g. encode gzip/zstd) that do not terminate requests
        has_terminal = any(
            h.get("handler") in ("reverse_proxy", "static_response", "subroute", "file_server")
            for h in r["handlers"]
        )
        if not has_terminal:
            continue
        return r
    return None


def _flatten_ordered_handlers(handlers: list) -> list:
    """Recursively unwrap matcher-less Caddy v2 subroute wrappers while preserving exact handler order."""
    ordered = []
    for h in handlers or []:
        if h.get("handler") == "subroute":
            sub_routes = h.get("routes") or []
            if all(not sr.get("match") for sr in sub_routes):
                for sr in sub_routes:
                    ordered.extend(_flatten_ordered_handlers(sr.get("handle") or []))
            else:
                ordered.append(h)
        else:
            ordered.append(h)
    return ordered


def verify_caddy_live_routes(live_json_text: str, env_map: dict) -> None:
    """Structurally verify effective host, path matcher, ordered handler chain, and upstream bindings."""
    cfg = json.loads(live_json_text)
    leaves = _extract_effective_routes(cfg)
    if not leaves:
        raise ValueError("Live Caddy config contains no HTTP routes")

    app_domain = (env_map.get("APP_DOMAIN") or "").strip().lower()
    if not app_domain:
        raise ValueError("APP_DOMAIN is required for Caddy route verification")

    # 1. Core APP_DOMAIN routes (checked by FIRST matching terminal route -> verifies precedence!)
    r_sse = _find_first_matching_route(leaves, app_domain, "/api/family/notifications/stream")
    if not r_sse or not any(_handler_contains_reverse_proxy(h, "family-hub:3100", require_sse=True) for h in r_sse["handlers"]):
        raise ValueError("APP_DOMAIN /api/family/notifications/stream missing SSE (flush_interval=-1) binding to family-hub:3100")

    r_hub = _find_first_matching_route(leaves, app_domain, "/api/family/health")
    if not r_hub or not any(_handler_contains_reverse_proxy(h, "family-hub:3100") for h in r_hub["handlers"]):
        raise ValueError("APP_DOMAIN /api/family/health missing reverse_proxy binding to family-hub:3100")

    r_edit = _find_first_matching_route(leaves, app_domain, "/share/abc123/edit")
    if not r_edit or not any(_handler_contains_reverse_proxy(h, "pingvin-share:3000") for h in r_edit["handlers"]):
        raise ValueError("APP_DOMAIN /share/*/edit missing reverse_proxy binding to pingvin-share:3000")

    # 2. Guarded /api/shares MUST have forward_auth -> family-hub:3100 (/_auth/api) BEFORE reverse_proxy -> pingvin-share:3000
    r_shares = _find_first_matching_route(leaves, app_domain, "/api/shares/test-id")
    if not r_shares:
        raise ValueError("APP_DOMAIN /api/shares/* route missing")
    ordered_share_handlers = _flatten_ordered_handlers(r_shares["handlers"])
    auth_idx = -1
    proxy_idx = -1
    for idx, h in enumerate(ordered_share_handlers):
        if auth_idx == -1 and _handler_contains_forward_auth(h, "family-hub:3100", "/_auth/api"):
            auth_idx = idx
        if _handler_contains_reverse_proxy(h, "pingvin-share:3000"):
            proxy_idx = idx
    if auth_idx == -1 or proxy_idx == -1 or auth_idx >= proxy_idx:
        raise ValueError(
            "APP_DOMAIN /api/shares/* route must execute forward_auth (family-hub:3100 /_auth/api) "
            "before reverse_proxy (pingvin-share:3000)"
        )

    r_fallback = _find_first_matching_route(leaves, app_domain, "/api/configs")
    if not r_fallback or not any(_handler_contains_reverse_proxy(h, "pingvin-share:3000") for h in r_fallback["handlers"]):
        raise ValueError("APP_DOMAIN fallback route missing reverse_proxy binding to pingvin-share:3000")

    # 3. Immich module verification (both enabled AND disabled states)
    enable_immich = feature_flag(env_map, 'ENABLE_IMMICH') == 'true'
    photos_domain = (env_map.get("PHOTOS_DOMAIN") or "").strip().lower()
    if enable_immich:
        if not photos_domain:
            raise ValueError("ENABLE_IMMICH=true requires PHOTOS_DOMAIN")
        r_immich = _find_first_matching_route(leaves, photos_domain, "/api/server/ping")
        if not r_immich or not any(_handler_contains_reverse_proxy(h, "immich-server:2283") for h in r_immich["handlers"]):
            raise ValueError("PHOTOS_DOMAIN missing reverse_proxy binding to immich-server:2283")
    else:
        for r in leaves:
            if any(_handler_contains_reverse_proxy(h, "immich-server:2283") for h in r["handlers"]):
                raise ValueError("ENABLE_IMMICH=false but live Caddy config still binds immich-server:2283")

    # 4. Artifact Host module verification (both /a/* and /api/artifact-host/* precedence)
    enable_artifact = feature_flag(env_map, 'ENABLE_ARTIFACT_HOST') == 'true'
    art_up = (env_map.get("ARTIFACT_HOST_UPSTREAM") or "artifact-host:4100").strip() or "artifact-host:4100"
    for art_path in ("/a/sample-slug/", "/api/artifact-host/health"):
        r_art = _find_first_matching_route(leaves, app_domain, art_path)
        if not r_art:
            raise ValueError(f"APP_DOMAIN missing route handling {art_path}")
        if enable_artifact:
            if not any(_handler_contains_reverse_proxy(h, art_up) for h in r_art["handlers"]):
                raise ValueError(
                    f"ENABLE_ARTIFACT_HOST=true but {art_path} does not proxy to {art_up}"
                )
        else:
            if any(_handler_contains_reverse_proxy(h, art_up) for h in r_art["handlers"]):
                raise ValueError(
                    f"ENABLE_ARTIFACT_HOST=false but {art_path} still proxies to {art_up}"
                )
            if not any(_handler_contains_static_status(h, {"404", "503"}) for h in r_art["handlers"]):
                raise ValueError(
                    f"ENABLE_ARTIFACT_HOST=false requires explicit 404/503 static closure on {art_path}"
                )

    # 5. Fail-closed private route verification manifest (never echoes private host/upstream)
    priv_manifest = (env_map.get("CADDY_PRIVATE_ROUTES_FILE") or "").strip()
    if priv_manifest:
        if not os.path.isfile(priv_manifest):
            raise ValueError("Configured CADDY_PRIVATE_ROUTES_FILE is missing (fail-closed)")
        try:
            with open(priv_manifest, "r", encoding="utf-8") as pf:
                priv_cfg = json.load(pf)
        except Exception as exc:
            raise ValueError(f"Configured CADDY_PRIVATE_ROUTES_FILE is unreadable/malformed JSON: {exc}") from exc
        if not isinstance(priv_cfg, dict) or not isinstance(priv_cfg.get("routes"), list) or not priv_cfg["routes"]:
            raise ValueError("Configured CADDY_PRIVATE_ROUTES_FILE must define a non-empty 'routes' list")
        for idx, entry in enumerate(priv_cfg["routes"], 1):
            if not isinstance(entry, dict):
                raise ValueError(f"Malformed private route entry #{idx}")
            rid = str(entry.get("id") or f"route-{idx}")
            phost = str(entry.get("host") or "").strip().lower()
            pup = str(entry.get("upstream") or "").strip()
            ppath = str(entry.get("path") or "/").strip() or "/"
            if not phost or not pup:
                raise ValueError(f"Private route id={rid} missing host or upstream")
            r_priv = _find_first_matching_route(leaves, phost, ppath)
            if not r_priv or not any(_handler_contains_reverse_proxy(h, pup) for h in r_priv["handlers"]):
                raise ValueError(f"Live Caddy config missing verified private route binding id={rid}")

    # 6. Optional extra required tokens (opaque index reporting only)
    extra_raw = env_map.get("CADDY_EXTRA_REQUIRED_TOKENS") or ""
    for idx, tok_req in enumerate([x.strip() for x in extra_raw.split(",") if x.strip()], 1):
        if tok_req not in live_json_text:
            raise ValueError(f"Live Caddy config missing required extra token #{idx}")


def _cli() -> int:
    parser = argparse.ArgumentParser(description="Orange Hub deploy & Caddy verification helper")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_env = sub.add_parser("parse-env")
    p_env.add_argument("env_file")
    p_env.add_argument("--key", default="")

    p_flag = sub.add_parser('feature-flag')
    p_flag.add_argument('env_file')
    p_flag.add_argument('key', choices=FEATURE_FLAGS)
    p_smoke = sub.add_parser("smoke-env")
    p_smoke.add_argument("env_file")

    p_frag = sub.add_parser("check-fragments")
    p_frag.add_argument("deploy_dir")

    p_rec = sub.add_parser("check-caddy-recreate")
    p_rec.add_argument("deploy_dir")
    p_rec.add_argument("--container", default="home-caddy")
    p_rec.add_argument("--allow-recreate", action="store_true")

    p_hash = sub.add_parser("verify-hashes")
    p_hash.add_argument("deploy_dir")
    p_hash.add_argument("--container", default="home-caddy")

    p_routes = sub.add_parser("verify-routes")
    p_routes.add_argument("deploy_dir")
    p_routes.add_argument("live_json_path", help="Path to live Caddy /config/ JSON or '-' for stdin")

    args = parser.parse_args()
    try:
        if args.cmd == 'feature-flag':
            sys.stdout.write(feature_flag(parse_compose_env_file(args.env_file), args.key))
            return 0
        if args.cmd == "smoke-env":
            em = parse_compose_env_file(args.env_file)
            flags = {key: feature_flag(em, key) for key in FEATURE_FLAGS}
            for key in ('APP_URL', 'PHOTOS_PUBLIC_URL'):
                url = em.get(key, '')
                if url and not re.fullmatch(r'https://[a-zA-Z0-9.-]+(?::[0-9]+)?/?', url):
                    raise ValueError('Gate 6 requires plain HTTPS origins')
                flags[key] = url
            sys.stdout.write(json.dumps(flags))
            return 0
        if args.cmd == "parse-env":
            em = parse_compose_env_file(args.env_file)
            if args.key:
                sys.stdout.write(em.get(args.key, ""))
            else:
                sys.stdout.write(json.dumps(em, sort_keys=True))
            return 0
        if args.cmd == "check-fragments":
            em = parse_compose_env_file(os.path.join(args.deploy_dir, ".env"))
            check_managed_caddy_fragments(args.deploy_dir, em)
            print("[OK] Managed Caddy fragment parity check passed.")
            return 0
        if args.cmd == "check-caddy-recreate":
            em = parse_compose_env_file(os.path.join(args.deploy_dir, ".env"))
            insp = subprocess.run(
                ["sudo", "docker", "inspect", args.container],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
            )
            insp_obj = {}
            if insp.returncode == 0 and insp.stdout.strip():
                arr = json.loads(insp.stdout)
                if isinstance(arr, list) and arr:
                    insp_obj = arr[0]
            res = evaluate_caddy_recreate_requirement(insp_obj, em, args.deploy_dir, args.allow_recreate)
            sys.stdout.write(json.dumps(res))
            return 0
        if args.cmd == "verify-hashes":
            manifest = verify_container_caddy_manifest(args.deploy_dir, args.container)
            sys.stdout.write(json.dumps(manifest, sort_keys=True))
            return 0
        if args.cmd == "verify-routes":
            em = parse_compose_env_file(os.path.join(args.deploy_dir, ".env"))
            if args.live_json_path == "-":
                raw = sys.stdin.read()
            else:
                with open(args.live_json_path, "r", encoding="utf-8") as f:
                    raw = f.read()
            verify_caddy_live_routes(raw, em)
            print("[OK] Structured Caddy live /config/ JSON route verification passed.")
            return 0
    except Exception as exc:
        sys.stderr.write(f"ERROR: {exc}\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(_cli())
