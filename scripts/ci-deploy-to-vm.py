#!/usr/bin/env python3
"""
Locked Auto-CD deployment orchestrator for self-hosted Mikan Hub.

Under an exclusive host-side deployment lock (<DEPLOY_DIR>/.deploy.lock) and BEFORE
the first remote write (syncing files, rebuilding containers, or reloading Caddy):
  1. Verifies checked-out GITHUB_SHA equals current origin/main (via git ls-remote)
     and has not been superseded by a newer already-deployed commit.
  2. Recomputes Android release eligibility against the live published baseline for
     EVERY deploy (even when initial detect-changes reported android_changed=false).
  3. Enforces monotonic versionCode and requires Gate 5 (android-build-ci) to have
     succeeded for the exact GITHUB_SHA before allowing signing/publishing.
  4. Validates candidate configs in an isolated staging directory before swapping,
     rolls back to the prior known-good config on failure, performs structured Caddy
     /config/ JSON route verification, and separates pending vs verified deploy state.
"""
import argparse
import base64
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import time
import uuid

SHA40_RE = re.compile(r"^[0-9a-f]{40}$")
BASE_VER_CODE_RE = re.compile(r"^\s*(?:val\s+)?baseVersionCode\s*=\s*([0-9]+)\b", re.MULTILINE)
VER_CODE_RE = re.compile(r"^\s*versionCode\s*=\s*([0-9]+)\b", re.MULTILINE)
NONNEG_INT_RE = re.compile(r"^[0-9]+$")
POS_INT_RE = re.compile(r"^[1-9][0-9]*$")
MAX_ANDROID_VERSION_CODE = 2147483647


def resolve_bash_bin() -> str:
    if os.name != "nt":
        return "bash"
    candidates = [
        os.environ.get("GIT_BASH_PATH", ""),
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files\Git\usr\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
        r"C:\Program Files (x86)\Git\usr\bin\bash.exe",
    ]
    for cand in candidates:
        if cand and os.path.isfile(cand):
            return cand
    git_exe = shutil.which("git")
    if git_exe:
        git_root = os.path.dirname(os.path.dirname(os.path.abspath(git_exe)))
        for rel in (os.path.join("bin", "bash.exe"), os.path.join("usr", "bin", "bash.exe")):
            cand = os.path.join(git_root, rel)
            if os.path.isfile(cand):
                return cand
    raise RuntimeError("Could not locate Git Bash on Windows (refusing WSL System32 bash.exe)")


def normalize_path_for_bash(p: str) -> str:
    if os.name == "nt":
        return p.replace("\\", "/")
    return p


def fsync_dir(dir_path: str) -> None:
    """Fsync parent directory on POSIX so renames/unlinks are durable across crash/reboot."""
    real_dir = os.path.abspath(dir_path)
    if os.name == "nt":
        return
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    fd = os.open(real_dir, flags)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def resolve_ssh_bin() -> str:
    return (os.environ.get("CI_DEPLOY_SSH_BIN") or "ssh").strip() or "ssh"


def atomic_write_json(path: str, payload: dict) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    tmp_path = f"{path}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2, sort_keys=True)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
        fsync_dir(parent)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
        raise


def verify_local_lock_held(lock_path: str, expected_token: str, *, require_owner_fence: bool = True) -> None:
    """
    Verify BOTH that lock_path is actively locked by a live holder AND (once fenced) that its
    fencing token in <lock_path>.owner.json still equals expected_token.
    Raises RuntimeError (fail closed) on lock loss or takeover.
    """
    if not os.path.exists(lock_path):
        raise RuntimeError(f"Deploy lock lost: missing lock file at {lock_path}")

    # Probe lock file non-blockingly: if acquisition SUCCEEDS, nobody holds the lock -> lock was LOST!
    probe_mode = "r+b" if os.name == "nt" else "rb"
    probe_fp = open(lock_path, probe_mode)
    try:
        acquired_unexpectedly = False
        if os.name == "nt":
            import msvcrt

            try:
                probe_fp.seek(0)
                msvcrt.locking(probe_fp.fileno(), msvcrt.LK_NBLCK, 1)
                acquired_unexpectedly = True
                probe_fp.seek(0)
                msvcrt.locking(probe_fp.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                acquired_unexpectedly = False
        else:
            import fcntl

            try:
                fcntl.flock(probe_fp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired_unexpectedly = True
                fcntl.flock(probe_fp.fileno(), fcntl.LOCK_UN)
            except BlockingIOError:
                acquired_unexpectedly = False
        if acquired_unexpectedly:
            raise RuntimeError(f"Deploy lock lost: lock file {lock_path} is no longer held")
    finally:
        probe_fp.close()

    if not require_owner_fence:
        return

    if not expected_token:
        raise RuntimeError("Deploy lock lost: empty fencing token")
    owner_path = f"{lock_path}.owner.json"
    if not os.path.exists(owner_path):
        raise RuntimeError(f"Deploy lock lost: missing lock owner metadata at {owner_path}")

    try:
        with open(owner_path, "r", encoding="utf-8") as f:
            owner = json.load(f)
    except Exception as exc:
        raise RuntimeError(f"Deploy lock lost: unreadable lock owner metadata {owner_path}: {exc}") from exc

    if not isinstance(owner, dict) or owner.get("token") != expected_token:
        raise RuntimeError(
            f"Deploy lock lost: fencing token mismatch at {owner_path} "
            f"(expected {expected_token[:8]}..., got {str(owner.get('token') if isinstance(owner, dict) else '')[:8]!r})"
        )
    if os.name != "nt":
        pid = owner.get("pid")
        if type(pid) is not int or pid <= 0:
            raise RuntimeError(f"Deploy lock lost: invalid owner pid in {owner_path}")
        try:
            os.kill(pid, 0)
        except ProcessLookupError as exc:
            raise RuntimeError(f"Deploy lock lost: lock holder pid {pid} is dead") from exc
        except PermissionError:
            pass


REMOTE_VERIFY_LOCK_FUNC = """\
def _fsync_dir(dir_path):
    import os
    flags = os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0)
    fd = os.open(os.path.abspath(dir_path), flags)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def _verify_vm_lock(lock_path, expected_token):
    import fcntl, json, os
    if not expected_token:
        raise SystemExit('Deploy lock lost: empty fencing token')
    owner_path = lock_path + '.owner.json'
    if os.path.islink(lock_path) or not os.path.isfile(lock_path) or not os.path.isfile(owner_path):
        raise SystemExit(f'Deploy lock lost: missing lock or owner metadata at {lock_path}')
    fp = open(lock_path, 'rb')
    try:
        try:
            fcntl.flock(fp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fp.fileno(), fcntl.LOCK_UN)
            raise SystemExit(f'Deploy lock lost: lock file {lock_path} is no longer held')
        except BlockingIOError:
            pass
    finally:
        fp.close()
    with open(owner_path, 'r', encoding='utf-8') as f:
        owner = json.load(f)
    if not isinstance(owner, dict) or owner.get('token') != expected_token:
        raise SystemExit('Deploy lock lost: fencing token mismatch on VM')
    pid = owner.get('pid')
    if type(pid) is not int or pid <= 0:
        raise SystemExit('Deploy lock lost: invalid lock holder pid on VM')
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        raise SystemExit(f'Deploy lock lost: lock holder pid {pid} is dead on VM')
    except PermissionError:
        pass
"""

# Two-phase remote lock script (R3-B4):
# Phase 1: Opens pre-provisioned lockPath read-only (ZERO VM file writes!) and acquires flock.
#          Emits 'LOCKED' and waits on stdin.
# Phase 2: Only upon receiving 'PUBLISH_FENCE' (after all SHA/Gate-5 admission checks pass)
#          atomically writes <lockPath>.owner.json and emits 'FENCED'.
REMOTE_SSH_LOCK_SCRIPT = """\
import base64
import fcntl
import json
import os
import sys
import time
import uuid

def _fsync_dir(dir_path):
    if os.name == 'nt':
        return
    flags = os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0)
    fd = os.open(os.path.abspath(dir_path), flags)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

def _atomic_write_owner(owner_path, payload):
    parent = os.path.dirname(os.path.abspath(owner_path))
    tmp_path = f'{owner_path}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp'
    try:
        with open(tmp_path, 'w', encoding='utf-8') as f:
            json.dump(payload, f, indent=2, sort_keys=True)
            f.write('\\n')
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, owner_path)
        _fsync_dir(parent)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
        raise

req = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
lock_path = req['lockPath']
owner_path = lock_path + '.owner.json'
token = req['token']

if os.path.islink(lock_path) or not os.path.isfile(lock_path):
    raise SystemExit(
        f'Pre-provisioned deploy lock file missing at {lock_path} '
        f'(refusing to create VM files before admission checks)'
    )

fp = open(lock_path, 'rb')
fence_published = False
try:
    fcntl.flock(fp.fileno(), fcntl.LOCK_EX)
    sys.stdout.write('LOCKED\\n')
    sys.stdout.flush()

    while True:
        cmd = sys.stdin.readline()
        if not cmd:
            break
        cmd = cmd.strip()
        if cmd == 'PUBLISH_FENCE':
            _atomic_write_owner(
                owner_path,
                {
                    'token': token,
                    'pid': os.getpid(),
                    'acquiredAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                },
            )
            fence_published = True
            sys.stdout.write('FENCED\\n')
            sys.stdout.flush()
        elif cmd == 'RELEASE':
            break
finally:
    if fence_published:
        try:
            _atomic_write_owner(owner_path, {'token': '', 'released': True})
        except Exception:
            pass
    try:
        fcntl.flock(fp.fileno(), fcntl.LOCK_UN)
    except Exception:
        pass
    try:
        fp.close()
    except Exception:
        pass
"""

REMOTE_READ_STATE_SCRIPT = """\
import base64
import os
import sys

p = base64.b64decode(sys.argv[1]).decode('utf-8')
if not os.path.exists(p):
    sys.stdout.write('ABSENT\\n')
else:
    sys.stdout.write('PRESENT\\n')
    with open(p, 'r', encoding='utf-8') as f:
        sys.stdout.write(f.read())
"""

REMOTE_WRITE_STATE_SCRIPT = (
    "import base64\n"
    "import json\n"
    "import os\n"
    "import sys\n"
    "import uuid\n"
    + REMOTE_VERIFY_LOCK_FUNC
    + """\
d = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
_verify_vm_lock(d['lockPath'], d['lockToken'])
p = d['path']
parent = os.path.dirname(os.path.abspath(p))
os.makedirs(parent, exist_ok=True)
t = f'{p}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp'
with open(t, 'w', encoding='utf-8') as f:
    json.dump(d['payload'], f, indent=2, sort_keys=True)
    f.write('\\n')
    f.flush()
    os.fsync(f.fileno())
_verify_vm_lock(d['lockPath'], d['lockToken'])
os.replace(t, p)
_fsync_dir(parent)
"""
)

REMOTE_TAR_EXTRACT_SCRIPT = (
    "import base64\n"
    "import json\n"
    "import os\n"
    "import subprocess\n"
    "import sys\n"
    + REMOTE_VERIFY_LOCK_FUNC
    + """\
d = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
_verify_vm_lock(d['lockPath'], d['lockToken'])
os.makedirs(d['dstDir'], exist_ok=True)
subprocess.run(['tar', '-C', d['dstDir'], '-xf', '-'], check=True)
"""
)

REMOTE_ROLLOUT_SCRIPT = (
    "import base64\n"
    "import hashlib\n"
    "import json\n"
    "import os\n"
    "import shutil\n"
    "import subprocess\n"
    "import sys\n"
    "import time\n"
    + REMOTE_VERIFY_LOCK_FUNC
    + """\
d = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
opt = d['optDir']
cand = d['candDir']
lp = d['lockPath']
tok = d['lockToken']
rollout_id = str(d.get('rolloutId') or '').strip()
if not rollout_id:
    raise RuntimeError('Missing rolloutId for REMOTE_ROLLOUT_SCRIPT')
recreate_caddy = bool(d.get('recreateCaddy', False))
_verify_vm_lock(lp, tok)

sys.path.insert(0, os.path.join(cand, 'scripts'))
import deploy_helpers
import pet_runtime
from pathlib import Path
root = Path(opt).resolve()

host_env = deploy_helpers.parse_compose_env_file(os.path.join(opt, '.env'))
enable_immich = deploy_helpers.feature_flag(host_env, 'ENABLE_IMMICH') == 'true'
pending = d['pending']
if pending.get('rolloutId') != rollout_id or pending.get('deployState') != 'pending':
    raise RuntimeError('Mismatched pending deployment')

os.makedirs(os.path.join(opt, 'caddy-conf.d'), exist_ok=True)
os.makedirs(os.path.join(opt, 'caddy-site-addons'), exist_ok=True)

# 0. Enforce flag-to-managed-fragment parity and explicit maintenance-window check for Caddy recreate
deploy_helpers.check_managed_caddy_fragments(opt, host_env)
insp_proc = subprocess.run(
    ['sudo', 'docker', 'inspect', 'home-caddy'],
    cwd=opt,
    stdin=subprocess.DEVNULL,
    capture_output=True,
    text=True,
)
insp_obj = {}
if insp_proc.returncode == 0 and insp_proc.stdout.strip():
    arr = json.loads(insp_proc.stdout)
    if isinstance(arr, list) and arr:
        insp_obj = arr[0]
recreate_plan = deploy_helpers.evaluate_caddy_recreate_requirement(insp_obj, host_env, opt, recreate_caddy)
need_recreate = bool(recreate_plan.get('needRecreate'))

# 1. Pre-validate candidate Caddyfile in an isolated container BEFORE modifying live files
subprocess.run(
    [
        'sudo', 'docker', 'compose',
        '--project-directory', opt,
        '-f', os.path.join(cand, 'docker-compose.yml'),
        'run', '-T', '--rm', '--no-deps',
        '-v', f"{os.path.join(cand, 'Caddyfile')}:/etc/caddy/Caddyfile:ro",
        '-v', f"{os.path.join(opt, 'caddy-conf.d')}:/etc/caddy/conf.d:ro",
        '-v', f"{os.path.join(opt, 'caddy-site-addons')}:/etc/caddy/site-addons:ro",
        '--entrypoint', 'caddy', 'caddy', 'validate', '--config', '/etc/caddy/Caddyfile',
    ],
    cwd=opt,
    stdin=subprocess.DEVNULL,
    check=True,
)

# 2. Snapshot COMPLETE known-good configs AND running container image IDs (retained through Gate 6)
backup_dir = os.path.join(opt, f'.deploy-rollback-{rollout_id}')
os.makedirs(backup_dir, mode=0o700, exist_ok=False)
pet_runtime.prepare(root, Path(cand), Path(backup_dir), 'true' if enable_immich else 'false')
for fn in ('Caddyfile', 'docker-compose.yml'):
    src_p = os.path.join(opt, fn)
    if os.path.isfile(src_p):
        shutil.copy2(src_p, os.path.join(backup_dir, fn))
for sub in ('immich', 'caddy', 'family-hub', 'patches', 'scripts'):
    src_sub = os.path.join(opt, sub)
    if os.path.isdir(src_sub):
        shutil.copytree(src_sub, os.path.join(backup_dir, sub), dirs_exist_ok=True)

pet_runtime.snapshot_images(root, Path(backup_dir), rollout_id)
state_p = root / '.last-deployed-commit.json'

def _rollback():
    for fn in ('Caddyfile', 'docker-compose.yml'):
        bak_p = os.path.join(backup_dir, fn)
        if os.path.isfile(bak_p):
            shutil.copy2(bak_p, os.path.join(opt, fn))
    for sub in ('immich', 'caddy', 'family-hub', 'patches', 'scripts'):
        bak_sub = os.path.join(backup_dir, sub)
        if os.path.isdir(bak_sub):
            dst_sub = os.path.join(opt, sub)
            if os.path.isdir(dst_sub):
                shutil.rmtree(dst_sub)
            shutil.copytree(bak_sub, dst_sub)
    pet_runtime.restore_services(root, Path(backup_dir))
    if need_recreate:
        subprocess.run(pet_runtime.compose(root) + ['up', '-d', '--force-recreate', '--no-deps', 'caddy'], cwd=opt, stdin=subprocess.DEVNULL, check=True)
    else:
        subprocess.run(
            ['sudo', 'docker', 'exec', 'home-caddy', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile'],
            cwd=opt,
            stdin=subprocess.DEVNULL,
            check=True,
        )
    if state_p.exists() and json.loads(state_p.read_text(encoding='utf-8')).get('deployState') == 'pending':
        pet_runtime.restore_pending(root, rollout_id)
    # Last: an interrupted rollback keeps its tags (and snapshot) and can simply be rerun.
    pet_runtime.finish_rollback(root, Path(backup_dir), rollout_id)
    shutil.rmtree(backup_dir, ignore_errors=True)

def _verify_live_caddy_routes(live_json_text):
    deploy_helpers.verify_caddy_live_routes(live_json_text, host_env)

try:
    _verify_vm_lock(lp, tok)
    # 3. Swap validated candidate files into live deployment directory
    for fn in ('Caddyfile', 'docker-compose.yml'):
        shutil.copy2(os.path.join(cand, fn), os.path.join(opt, fn))
    for sub in ('immich', 'caddy', 'family-hub', 'patches', 'scripts'):
        src_sub = os.path.join(cand, sub)
        if os.path.isdir(src_sub):
            shutil.copytree(src_sub, os.path.join(opt, sub), dirs_exist_ok=True)

    # 4. Build pingvin-share (derived patch image) & family-hub, check Immich bindings when enabled
    pet_runtime.switch(root, Path(cand), Path(backup_dir))
    compose = pet_runtime.compose(root)
    subprocess.run(compose + ['build', 'pingvin-share', 'family-hub'], cwd=opt, stdin=subprocess.DEVNULL, check=True)
    pet_runtime.probe(root)
    if enable_immich:
        dry = subprocess.run(
            compose + ['run', '-T', '--rm', '--no-deps', 'family-hub', 'node', 'server.js', '--check-immich-bindings', '--dry-run'],
            cwd=opt, stdin=subprocess.DEVNULL, capture_output=True, text=True, check=True,
        )
        if (root / pet_runtime.ACTIVE).exists() and '(0 pending migration)' not in dry.stdout:
            raise RuntimeError('Pet rollout requires zero pending binding migrations')

    _verify_vm_lock(lp, tok)
    subprocess.run(compose + ['up', '-d', '--no-build', 'pingvin-share', 'family-hub'], cwd=opt, stdin=subprocess.DEVNULL, check=True)
    pet_runtime.verify(root)

    # 5. Hot-reload Caddy on config-only updates; recreate ONLY when explicitly authorized via --recreate-caddy
    if need_recreate:
        subprocess.run(compose + ['up', '-d', '--force-recreate', '--no-deps', 'caddy'], cwd=opt, stdin=subprocess.DEVNULL, check=True)
    else:
        subprocess.run(['sudo', 'docker', 'exec', 'home-caddy', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile'], cwd=opt, stdin=subprocess.DEVNULL, check=True)

    # 6. Verify SHA-256 of main Caddyfile AND every imported *.caddy fragment inside home-caddy
    deploy_helpers.verify_container_caddy_manifest(opt, 'home-caddy')

    live_cfg_text = ''
    last_err = ''
    for _ in range(30):
        probe = subprocess.run(
            ['sudo', 'docker', 'exec', 'home-caddy', 'wget', '-qO-', 'http://127.0.0.1:2019/config/'],
            cwd=opt,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
        )
        if probe.returncode == 0 and probe.stdout.strip():
            live_cfg_text = probe.stdout
            break
        last_err = (probe.stderr or '').strip()
        time.sleep(0.5)

    if not live_cfg_text:
        raise RuntimeError(f'Failed to query running Caddy admin config: {last_err}')
    _verify_live_caddy_routes(live_cfg_text)
    subprocess.run(['sudo', 'docker', 'ps', '--format', 'table {{.Names}}\\t{{.Status}}'], cwd=opt, stdin=subprocess.DEVNULL, check=True)
    # Persist pending inside the host-side rollback boundary, not via a second SSH hop.
    tmp = state_p.with_suffix(f'.tmp.{os.getpid()}')
    with tmp.open('w', encoding='utf-8') as f:
        json.dump(pending, f, indent=2, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    _verify_vm_lock(lp, tok)
    os.replace(tmp, state_p)
    _fsync_dir(opt)
except BaseException:
    _verify_vm_lock(lp, tok)
    _rollback()
    raise
finally:
    shutil.rmtree(cand, ignore_errors=True)
"""
)

REMOTE_ROLLBACK_ROLLOUT_SCRIPT = (
    "import base64\n"
    "import json\n"
    "import os\n"
    "import shutil\n"
    "import subprocess\n"
    "import sys\n"
    "import time\n"
    + REMOTE_VERIFY_LOCK_FUNC
    + """\
d = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
opt = d['optDir']
lp = d['lockPath']
tok = d['lockToken']
rollout_id = str(d.get('rolloutId') or '').strip()
_verify_vm_lock(lp, tok)

state_p = os.path.join(opt, '.last-deployed-commit.json')
if not os.path.isfile(state_p):
    raise RuntimeError(f'Missing {state_p} for rollback')
with open(state_p, 'r', encoding='utf-8') as f:
    cur = json.load(f)
if cur.get('rolloutId') != rollout_id or cur.get('deployState') != 'pending':
    raise RuntimeError(f'Refusing rollback: active rolloutId ({cur.get("rolloutId")}) != {rollout_id}')

backup_dir = os.path.join(opt, f'.deploy-rollback-{rollout_id}')
if not os.path.isdir(backup_dir):
    raise RuntimeError(f'Missing rollback snapshot directory: {backup_dir}')

for fn in ('Caddyfile', 'docker-compose.yml'):
    bak_p = os.path.join(backup_dir, fn)
    if os.path.isfile(bak_p):
        shutil.copy2(bak_p, os.path.join(opt, fn))
for sub in ('immich', 'caddy', 'family-hub', 'patches', 'scripts'):
    bak_sub = os.path.join(backup_dir, sub)
    if os.path.isdir(bak_sub):
        dst_sub = os.path.join(opt, sub)
        if os.path.isdir(dst_sub):
            shutil.rmtree(dst_sub)
        shutil.copytree(bak_sub, dst_sub)

from pathlib import Path
sys.path.insert(0, backup_dir)
import pet_runtime
root = Path(opt).resolve()
pet_runtime.restore_services(root, Path(backup_dir))
rel = subprocess.run(['sudo', 'docker', 'exec', 'home-caddy', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile'], cwd=opt, stdin=subprocess.DEVNULL, check=False)
if rel.returncode != 0:
    subprocess.run(pet_runtime.compose(root) + ['up', '-d', '--force-recreate', '--no-deps', 'caddy'], cwd=opt, stdin=subprocess.DEVNULL, check=True)

_verify_vm_lock(lp, tok)
pet_runtime.restore_pending(root, rollout_id)
# Last: an interrupted rollback keeps its tags (and snapshot) and can simply be rerun.
# Also undoes an unfinished prev-stable settlement of this rollout.
if hasattr(pet_runtime, 'finish_rollback'):
    pet_runtime.finish_rollback(root, Path(backup_dir), rollout_id)
elif hasattr(pet_runtime, 'cleanup_rollback_tags'):
    pet_runtime.cleanup_rollback_tags(Path(backup_dir), rollout_id)
else:
    print('[rollback] Snapshot predates rollback image tags; nothing to clean')
shutil.rmtree(backup_dir, ignore_errors=True)
print(f'[ROLLBACK OK] Restored previous verified state after failed rollout {rollout_id}')
"""
)

# Run the admitted storage code, not a possibly older copy on the VM. No
# candidate files are staged before preflight, and no lease data goes in argv.
REMOTE_STORAGE = (REMOTE_VERIFY_LOCK_FUNC + Path(__file__).with_name('deploy_storage.py').read_text(encoding='utf-8') + '''
import sys
d = json.load(sys.stdin)
root = Path(d['optDir']).resolve()
def fence():
    _verify_vm_lock(d['lockPath'], d['lockToken'])
fence()
''')
REMOTE_PREFLIGHT_SCRIPT = REMOTE_STORAGE + '''
try:
    preflight(root, fence, _fsync_dir)
except RuntimeError as error:
    raise SystemExit(str(error)) from None
except Exception:
    raise SystemExit('Storage preflight failed; check disk and family-hub SQLite backup access') from None
'''
# The admitted pet_runtime as an in-memory module, for the verified settlement only.
REMOTE_PET_RUNTIME_MODULE = (
    "import types as _types\n"
    "_pet = _types.ModuleType('pet_runtime')\n"
    "_pet.__file__ = 'pet_runtime.py'\n"
    "exec(compile(" + repr(Path(__file__).with_name('pet_runtime.py').read_text(encoding='utf-8'))
    + ", 'pet_runtime.py', 'exec'), _pet.__dict__)\n"
    "sys.modules['pet_runtime'] = _pet\n"
)
REMOTE_SETTLE_SCRIPT = REMOTE_STORAGE + REMOTE_PET_RUNTIME_MODULE + '''
try:
    settle_rollout(root, d['rolloutId'], d['gitSha'], fence, _fsync_dir)
except RuntimeError as error:
    raise SystemExit(f'Settlement incomplete, rollout not marked verified ({error}); rerun --mark-verified') from None
except Exception:
    raise SystemExit('Settlement incomplete, rollout not marked verified; rerun --mark-verified') from None
'''
REMOTE_CLEANUP_BACKUP_SCRIPT = REMOTE_STORAGE + REMOTE_PET_RUNTIME_MODULE + '''
try:
    cleanup_verified(root, d['rolloutId'], d['gitSha'], fence, _fsync_dir)
except Exception:
    raise SystemExit('Verified cleanup incomplete; check deployment records and rollback snapshot') from None
'''

REMOTE_RECONCILE_JOURNAL_SCRIPT = (
    "import base64\n"
    "import json\n"
    "import os\n"
    "import subprocess\n"
    "import sys\n"
    "import tempfile\n"
    + REMOTE_VERIFY_LOCK_FUNC
    + """\
d = json.loads(sys.stdin.read())
bdir = d['buildDir']
sid = d['shareId']
jpath = os.path.join(bdir, f'.publish-journal-{sid}.json')
if not os.path.exists(jpath):
    print('NO_PENDING_JOURNAL')
    raise SystemExit(0)
_verify_vm_lock(d['lockPath'], d['lockToken'])
cfg = {
    'pingvinDb': d['pingvinDb'],
    'uploadsDir': d['uploadsDir'],
    'shareId': sid,
    'lockPath': os.path.join(bdir, '.publish.lock'),
    'stateFile': os.path.join(bdir, '.last-published-android.json'),
    'journalFile': jpath,
}
cfg_b64 = base64.b64encode(json.dumps(cfg).encode('utf-8')).decode('ascii')
fd, tmp_helper = tempfile.mkstemp(prefix='fh-reconcile-', suffix='.py')
try:
    with os.fdopen(fd, 'wb') as hf:
        hf.write(base64.b64decode(d['helperB64']))
    subprocess.run(['python3', '-B', tmp_helper, '--reconcile-only', '--config-b64', cfg_b64], check=True)
finally:
    try:
        os.remove(tmp_helper)
    except OSError:
        pass
print('RECONCILED_PENDING_JOURNAL')
"""
)

ALL_REMOTE_PYTHON_PAYLOADS = {
    "REMOTE_VERIFY_LOCK_FUNC": REMOTE_VERIFY_LOCK_FUNC,
    "REMOTE_SSH_LOCK_SCRIPT": REMOTE_SSH_LOCK_SCRIPT,
    "REMOTE_READ_STATE_SCRIPT": REMOTE_READ_STATE_SCRIPT,
    "REMOTE_WRITE_STATE_SCRIPT": REMOTE_WRITE_STATE_SCRIPT,
    "REMOTE_TAR_EXTRACT_SCRIPT": REMOTE_TAR_EXTRACT_SCRIPT,
    "REMOTE_ROLLOUT_SCRIPT": REMOTE_ROLLOUT_SCRIPT,
    "REMOTE_ROLLBACK_ROLLOUT_SCRIPT": REMOTE_ROLLBACK_ROLLOUT_SCRIPT,
    "REMOTE_PREFLIGHT_SCRIPT": REMOTE_PREFLIGHT_SCRIPT,
    "REMOTE_CLEANUP_BACKUP_SCRIPT": REMOTE_CLEANUP_BACKUP_SCRIPT,
    "REMOTE_RECONCILE_JOURNAL_SCRIPT": REMOTE_RECONCILE_JOURNAL_SCRIPT,
}


class LocalExclusiveLock:
    def __init__(self, lock_path: str, timeout_sec: float = 300.0):
        self.lock_path = lock_path
        self.owner_path = f"{lock_path}.owner.json"
        self.timeout_sec = timeout_sec
        self.token = uuid.uuid4().hex
        self.fence_published = False
        self._fp = None

    def __enter__(self):
        if os.path.islink(self.lock_path) or not os.path.isfile(self.lock_path):
            raise RuntimeError(
                f"Pre-provisioned deploy lock file missing at {self.lock_path} "
                "(refusing to create files before admission checks)"
            )
        open_mode = "r+b" if os.name == "nt" else "rb"
        self._fp = open(self.lock_path, open_mode)
        deadline = time.monotonic() + self.timeout_sec
        if os.name == "nt":
            import msvcrt

            while True:
                try:
                    self._fp.seek(0)
                    msvcrt.locking(self._fp.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"Timed out waiting for deploy lock {self.lock_path}")
                    time.sleep(0.1)
        else:
            import fcntl

            while True:
                try:
                    fcntl.flock(self._fp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise TimeoutError(f"Timed out waiting for deploy lock {self.lock_path}")
                    time.sleep(0.2)
        return self

    def publish_fence(self) -> None:
        if self._fp is None:
            raise RuntimeError(f"Cannot publish fence: local lock handle closed for {self.lock_path}")
        verify_local_lock_held(self.lock_path, self.token, require_owner_fence=False)
        atomic_write_json(
            self.owner_path,
            {
                "token": self.token,
                "pid": os.getpid(),
                "acquiredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            },
        )
        self.fence_published = True

    def assert_locked(self) -> None:
        if self._fp is None:
            raise RuntimeError(f"Deploy lock lost: local lock handle closed for {self.lock_path}")
        verify_local_lock_held(self.lock_path, self.token, require_owner_fence=self.fence_published)

    def _release_lock_fd(self, *, clear_owner: bool = True) -> None:
        if self._fp is not None:
            if clear_owner and self.fence_published:
                try:
                    atomic_write_json(self.owner_path, {"token": "", "released": True})
                except Exception:
                    pass
            try:
                if os.name == "nt":
                    import msvcrt

                    self._fp.seek(0)
                    msvcrt.locking(self._fp.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(self._fp.fileno(), fcntl.LOCK_UN)
            except Exception:
                pass
            try:
                self._fp.close()
            except Exception:
                pass
            self._fp = None
            self.fence_published = False

    def __exit__(self, exc_type, exc, tb):
        self._release_lock_fd(clear_owner=True)


class RemoteSshDeployLock:
    """
    Holds an exclusive flock on a pre-provisioned VM lock file over a dedicated SSH session.
    Phase 1 (__enter__): acquires flock read-only with ZERO VM file modifications.
    Phase 2 (publish_fence): called ONLY after SHA + Gate 5 admission checks succeed, writing
    <lock_path>.owner.json fencing metadata for subsequent remote write operations.
    """

    def __init__(self, ssh_target: str, ssh_opts: list, lock_path: str, *, ssh_bin: str = ""):
        self.ssh_target = ssh_target
        self.ssh_opts = list(ssh_opts)
        self.lock_path = lock_path
        self.owner_path = f"{lock_path}.owner.json"
        self.token = uuid.uuid4().hex
        self.ssh_bin = ssh_bin or resolve_ssh_bin()
        self.fence_published = False
        self._proc = None

    def __enter__(self):
        req_b64 = base64.b64encode(
            json.dumps({"lockPath": self.lock_path, "token": self.token}).encode("utf-8")
        ).decode("ascii")
        cmd = [
            self.ssh_bin,
            "-o", "ServerAliveInterval=15",
            "-o", "ServerAliveCountMax=3",
            *self.ssh_opts,
            self.ssh_target,
            f"python3 -B -c {shlex.quote(REMOTE_SSH_LOCK_SCRIPT)} {shlex.quote(req_b64)}",
        ]
        self._proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        line = self._proc.stdout.readline().strip()
        if line != "LOCKED":
            err = self._proc.stderr.read() if self._proc.stderr else ""
            self._cleanup()
            raise RuntimeError(f"Failed to acquire remote deploy lock {self.lock_path} on {self.ssh_target}: {err}")
        return self

    def publish_fence(self) -> None:
        self.assert_locked()
        if self.fence_published:
            return
        try:
            self._proc.stdin.write("PUBLISH_FENCE\n")
            self._proc.stdin.flush()
        except Exception as exc:
            raise RuntimeError(f"Failed to send PUBLISH_FENCE to remote lock holder: {exc}") from exc
        line = self._proc.stdout.readline().strip()
        if line != "FENCED":
            err = self._proc.stderr.read() if self._proc.stderr else ""
            self._cleanup()
            raise RuntimeError(f"Failed to publish remote deploy fencing metadata for {self.lock_path}: {err}")
        self.fence_published = True

    def assert_locked(self) -> None:
        if self._proc is None or self._proc.poll() is not None:
            rc = self._proc.poll() if self._proc is not None else None
            raise RuntimeError(
                f"Deploy lock lost: remote SSH lock session for {self.lock_path} terminated (exit={rc})"
            )

    def _cleanup(self):
        if self._proc is not None:
            try:
                if self._proc.stdin:
                    self._proc.stdin.close()
            except Exception:
                pass
            try:
                self._proc.wait(timeout=15)
            except Exception:
                try:
                    self._proc.kill()
                except Exception:
                    pass
            self._proc = None
            self.fence_published = False

    def __exit__(self, exc_type, exc, tb):
        self._cleanup()


def query_remote_main_sha(repo_root: str, git_remote: str, main_ref: str) -> str:
    proc = subprocess.run(
        ["git", "-C", repo_root, "ls-remote", git_remote, main_ref],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Failed to query {git_remote} {main_ref}: {proc.stderr.strip()}")
    matches = []
    for line in proc.stdout.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[1] == main_ref:
            matches.append(parts[0].lower())
    if len(matches) != 1 or not SHA40_RE.match(matches[0]):
        raise RuntimeError(
            f"Unexpected git ls-remote output for {git_remote} {main_ref}: {proc.stdout.strip()!r}"
        )
    return matches[0]


def is_git_ancestor(repo_root: str, maybe_older: str, maybe_newer: str) -> bool:
    if not SHA40_RE.match(maybe_older) or not SHA40_RE.match(maybe_newer):
        return False
    proc = subprocess.run(
        ["git", "-C", repo_root, "merge-base", "--is-ancestor", maybe_older, maybe_newer],
        capture_output=True,
        text=True,
    )
    return proc.returncode == 0


def read_last_deployed_state_remote(ssh_target: str, ssh_opts: list, state_path: str):
    path_b64 = base64.b64encode(state_path.encode("utf-8")).decode("ascii")
    proc = subprocess.run(
        [resolve_ssh_bin(), *ssh_opts, ssh_target, f"python3 -B -c {shlex.quote(REMOTE_READ_STATE_SCRIPT)} {shlex.quote(path_b64)}"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Failed to read remote deployed state {state_path}: {proc.stderr.strip()}")
    lines = proc.stdout.splitlines()
    if not lines:
        raise RuntimeError("Empty response reading remote deployed state")
    if lines[0] == "ABSENT":
        return None
    if lines[0] != "PRESENT":
        raise RuntimeError(f"Unexpected remote deployed state header: {lines[0]!r}")
    return json.loads("\n".join(lines[1:]))


def write_last_deployed_state_remote(
    ssh_target: str,
    ssh_opts: list,
    state_path: str,
    payload: dict,
    *,
    lock_path: str,
    lock_token: str,
) -> None:
    req_b64 = base64.b64encode(
        json.dumps(
            {"path": state_path, "payload": payload, "lockPath": lock_path, "lockToken": lock_token}
        ).encode("utf-8")
    ).decode("ascii")
    subprocess.run(
        [resolve_ssh_bin(), *ssh_opts, ssh_target, f"python3 -B -c {shlex.quote(REMOTE_WRITE_STATE_SCRIPT)} {shlex.quote(req_b64)}"],
        check=True,
    )


def run_detect_android_changes(
    repo_root: str,
    *,
    ssh_target: str = "",
    ssh_opts_str: str = "",
    remote_build_dir: str = "",
    baseline_file: str = "",
) -> dict:
    bash_bin = resolve_bash_bin()
    script_path = normalize_path_for_bash(os.path.join(repo_root, "scripts", "detect-android-changes.sh"))
    cmd = [bash_bin, script_path, "--repo", normalize_path_for_bash(repo_root), "--mode", "release"]
    env = dict(os.environ)
    env["GITHUB_OUTPUT"] = ""
    if baseline_file:
        cmd.extend(["--baseline-file", normalize_path_for_bash(baseline_file)])
    else:
        cmd.extend(["--ssh-target", ssh_target])
        if remote_build_dir:
            cmd.extend(["--remote-build-dir", remote_build_dir])
        if ssh_opts_str:
            env["SSH_OPTS"] = ssh_opts_str

    proc = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if proc.stdout:
        sys.stdout.write(proc.stdout)
    if proc.stderr:
        sys.stderr.write(proc.stderr)
    if proc.returncode != 0:
        raise RuntimeError(f"detect-android-changes.sh failed under deploy lock (exit {proc.returncode})")
    parsed = {}
    for line in proc.stdout.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            parsed[k.strip()] = v.strip()
    return parsed


def read_gradle_version_code(
    repo_root: str,
    *,
    offset_raw: str = "",
    override_raw: str = "",
) -> int:
    gradle_path = os.path.join(repo_root, "android", "app", "build.gradle.kts")
    with open(gradle_path, "r", encoding="utf-8") as f:
        text = f.read()
    m = BASE_VER_CODE_RE.search(text) or VER_CODE_RE.search(text)
    if not m:
        raise RuntimeError(f"Could not parse baseVersionCode or versionCode from {gradle_path}")
    base_code = int(m.group(1))
    if base_code <= 0 or base_code > MAX_ANDROID_VERSION_CODE:
        raise RuntimeError(f"Invalid base versionCode in {gradle_path}: {base_code}")

    off_s = str(offset_raw or "").strip() or "0"
    if not NONNEG_INT_RE.match(off_s) or int(off_s) > MAX_ANDROID_VERSION_CODE:
        raise RuntimeError(f"Invalid ANDROID_VERSION_CODE_OFFSET: {offset_raw!r}")
    offset = int(off_s)

    ovr_s = str(override_raw or "").strip()
    if ovr_s:
        if not POS_INT_RE.match(ovr_s) or int(ovr_s) > MAX_ANDROID_VERSION_CODE:
            raise RuntimeError(f"Invalid ANDROID_VERSION_CODE_OVERRIDE: {override_raw!r}")
        return int(ovr_s)

    eff = base_code + offset
    if eff <= 0 or eff > MAX_ANDROID_VERSION_CODE:
        raise RuntimeError(f"Computed effective versionCode out of range: base={base_code} + offset={offset}")
    return eff


def stream_tar_fenced_remote(
    ssh_target: str,
    ssh_opts: list,
    src_dir: str,
    tar_args: list | None,
    dst_dir: str,
    *,
    lock_ctx,
) -> None:
    """Stream a tar archive to the remote VM ONLY if the VM deploy lock is still held with our fencing token."""
    lock_ctx.assert_locked()
    req_b64 = base64.b64encode(
        json.dumps({"dstDir": dst_dir, "lockPath": lock_ctx.lock_path, "lockToken": lock_ctx.token}).encode("utf-8")
    ).decode("ascii")
    cmd = ([sys.executable, '-B', os.path.join(src_dir, 'scripts', 'pet_runtime.py'), 'archive']
           if tar_args is None else ['tar', '-C', src_dir, '-cf', '-', *tar_args])
    tar_p = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
    )
    ssh_p = subprocess.Popen(
        [resolve_ssh_bin(), *ssh_opts, ssh_target, f"python3 -B -c {shlex.quote(REMOTE_TAR_EXTRACT_SCRIPT)} {shlex.quote(req_b64)}"],
        stdin=tar_p.stdout,
    )
    tar_p.stdout.close()
    ssh_rc = ssh_p.wait()
    tar_rc = tar_p.wait()
    if tar_rc != 0 or ssh_rc != 0:
        raise RuntimeError(
            f"Fenced remote sync failed for {src_dir} -> {ssh_target}:{dst_dir} (tar={tar_rc}, ssh={ssh_rc})"
        )


# The storage payloads (the cleanup one embeds pet_runtime.py) travel over stdin with
# their request: the command line stays tiny, far below the Windows 32,767-character limit.
REMOTE_STDIN_RUNNER = ('import io,json,sys; m=json.load(sys.stdin); sys.stdin=io.StringIO(m["data"]); '
                       'exec(compile(m["script"],"remote-storage","exec"),{"__name__":"__main__"})')


def run_storage_remote(ssh_target, ssh_opts, opt_dir, lock_ctx, script, **fields):
    lock_ctx.assert_locked()
    request = dict(optDir=opt_dir, lockPath=lock_ctx.lock_path, lockToken=lock_ctx.token, **fields)
    proc = subprocess.run([resolve_ssh_bin(), *ssh_opts, ssh_target, f'python3 -B -c {shlex.quote(REMOTE_STDIN_RUNNER)}'],
                          input=json.dumps(dict(script=script, data=json.dumps(request))), text=True)
    if proc.returncode:
        raise RuntimeError('Remote deployment storage guard failed')


def sync_and_rollout_remote(
    repo_root: str,
    ssh_target: str,
    ssh_opts: list,
    remote_opt_dir: str,
    *,
    lock_ctx,
    pending: dict,
    recreate_caddy: bool = False,
) -> None:
    rollout_id = pending['rolloutId']
    run_storage_remote(ssh_target, ssh_opts, remote_opt_dir, lock_ctx, REMOTE_PREFLIGHT_SCRIPT)
    # Stage candidate files into an isolated directory under the host deploy lock BEFORE live swap.
    cand_dir = f"{remote_opt_dir}/.deploy-candidate-{rollout_id}"
    stream_tar_fenced_remote(
        ssh_target,
        ssh_opts,
        repo_root,
        [
            "Caddyfile",
            "docker-compose.yml",
            "immich/docker-compose.yml",
            "caddy/templates",
            "scripts/deploy_helpers.py",
        ],
        cand_dir,
        lock_ctx=lock_ctx,
    )
    stream_tar_fenced_remote(
        ssh_target,
        ssh_opts,
        repo_root,
        None,  # tracked family-hub and allowlisted pet runtime from the admitted commit
        cand_dir,
        lock_ctx=lock_ctx,
    )
    stream_tar_fenced_remote(
        ssh_target,
        ssh_opts,
        os.path.join(repo_root, "patches", "pingvin"),
        ["--exclude=__pycache__", "--exclude=*.pyc", "."],
        f"{cand_dir}/patches/pingvin",
        lock_ctx=lock_ctx,
    )

    lock_ctx.assert_locked()
    rollout_req_b64 = base64.b64encode(
        json.dumps(
            {
                "optDir": remote_opt_dir,
                "candDir": cand_dir,
                "lockPath": lock_ctx.lock_path,
                "lockToken": lock_ctx.token,
                "recreateCaddy": bool(recreate_caddy),
                "rolloutId": rollout_id,
                "pending": pending,
            }
        ).encode("utf-8")
    ).decode("ascii")
    subprocess.run(
        [resolve_ssh_bin(), *ssh_opts, ssh_target, f"python3 -B -c {shlex.quote(REMOTE_ROLLOUT_SCRIPT)} {shlex.quote(rollout_req_b64)}"],
        check=True,
    )


def reconcile_pending_android_journal_local(
    repo_root: str,
    *,
    build_dir: str,
    share_id: str,
    pingvin_db: str,
    uploads_dir: str,
    lock_ctx,
) -> bool:
    """Reconcile a pending Android publish journal locally (without rebuilding/signing) if present."""
    journal_path = os.path.join(build_dir, f".publish-journal-{share_id}.json")
    if not os.path.exists(journal_path):
        return False

    lock_ctx.assert_locked()
    helper_path = os.path.join(repo_root, "scripts", "android-publish-helper.py")
    cfg = {
        "pingvinDb": pingvin_db,
        "uploadsDir": uploads_dir,
        "shareId": share_id,
        "lockPath": os.path.join(build_dir, ".publish.lock"),
        "stateFile": os.path.join(build_dir, ".last-published-android.json"),
        "journalFile": journal_path,
    }
    cfg_b64 = base64.b64encode(json.dumps(cfg).encode("utf-8")).decode("ascii")
    env = dict(os.environ)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    subprocess.run(
        [sys.executable, "-B", helper_path, "--reconcile-only", "--config-b64", cfg_b64],
        check=True,
        env=env,
    )
    print(f"Reconciled pending Android publish journal ({journal_path}) without rebuilding or signing.")
    return True


def reconcile_pending_android_journal_remote(
    repo_root: str,
    *,
    ssh_target: str,
    ssh_opts: list,
    remote_build_dir: str,
    share_id: str,
    pingvin_db: str,
    uploads_dir: str,
    lock_ctx,
) -> bool:
    """Detect and reconcile any pending Android publish journal on the remote VM under the fenced deploy lock."""
    lock_ctx.assert_locked()
    helper_path = os.path.join(repo_root, "scripts", "android-publish-helper.py")
    with open(helper_path, "rb") as f:
        helper_b64 = base64.b64encode(f.read()).decode("ascii")
    req = {
        "buildDir": remote_build_dir,
        "shareId": share_id,
        "pingvinDb": pingvin_db,
        "uploadsDir": uploads_dir,
        "lockPath": lock_ctx.lock_path,
        "lockToken": lock_ctx.token,
        "helperB64": helper_b64,
    }
    proc = subprocess.run(
        [resolve_ssh_bin(), *ssh_opts, ssh_target, f"python3 -B -c {shlex.quote(REMOTE_RECONCILE_JOURNAL_SCRIPT)}"],
        input=json.dumps(req),
        text=True,
        capture_output=True,
    )
    if proc.stdout:
        sys.stdout.write(proc.stdout)
    if proc.stderr:
        sys.stderr.write(proc.stderr)
    if proc.returncode != 0:
        raise RuntimeError(f"Failed to reconcile pending Android journal on {ssh_target} (exit {proc.returncode})")
    return "RECONCILED_PENDING_JOURNAL" in proc.stdout


def run_locked_deploy(args) -> int:
    repo_root = os.path.abspath(args.repo)
    github_sha = (args.github_sha or os.environ.get("GITHUB_SHA", "")).strip().lower()
    if not SHA40_RE.match(github_sha):
        raise ValueError(f"Invalid or missing GITHUB_SHA: {github_sha!r}")

    head_sha = subprocess.check_output(
        ["git", "-C", repo_root, "rev-parse", "--verify", "HEAD"],
        text=True,
    ).strip().lower()
    if head_sha != github_sha:
        raise RuntimeError(f"Checked-out HEAD ({head_sha}) does not match GITHUB_SHA ({github_sha})")

    local_test_dir = (args.local_test_dir or "").strip()
    remote_opt_dir = args.remote_opt_dir.rstrip("/")
    remote_build_dir = f"{remote_opt_dir}/android-build"
    share_id = (args.android_share_id or os.environ.get("ANDROID_APP_SHARE_ID", "orange-hub-android")).strip()
    ssh_opts_str = (
        args.ssh_opts
        or os.environ.get("SSH_OPTS")
        or f"-o StrictHostKeyChecking=yes -o UserKnownHostsFile={os.path.expanduser('~/.ssh/known_hosts')} -o BatchMode=yes -o ConnectTimeout=20"
    )
    ssh_opts = shlex.split(ssh_opts_str)

    if local_test_dir:
        os.makedirs(local_test_dir, exist_ok=True)
        lock_ctx = LocalExclusiveLock(os.path.join(local_test_dir, ".deploy.lock"))
        pingvin_db = (args.pingvin_db or "").strip() or os.path.join(
            local_test_dir, "data", "pingvin", "data", "pingvin-share.db"
        )
        pingvin_uploads_dir = (args.pingvin_uploads_dir or "").strip() or os.path.join(
            local_test_dir, "data", "pingvin", "data", "uploads", "shares"
        )
    else:
        if not args.ssh_target:
            raise ValueError("--ssh-target is required when --local-test-dir is not set")
        lock_ctx = RemoteSshDeployLock(args.ssh_target, ssh_opts, f"{remote_opt_dir}/.deploy.lock")
        pingvin_db = (args.pingvin_db or os.environ.get("PINGVIN_DB_PATH", "")).strip() or (
            f"{remote_opt_dir}/data/pingvin/data/pingvin-share.db"
        )
        pingvin_uploads_dir = (args.pingvin_uploads_dir or os.environ.get("PINGVIN_UPLOADS_DIR", "")).strip() or (
            f"{remote_opt_dir}/data/pingvin/data/uploads/shares"
        )

    with lock_ctx:
        # 1. Fail-fast preflight SHA check before remote state & Android baseline reads
        remote_main_sha = query_remote_main_sha(repo_root, args.git_remote, args.main_ref)
        if github_sha != remote_main_sha:
            raise RuntimeError(
                f"Stale deploy rejected before first remote write: checked-out SHA {github_sha} "
                f"!= current {args.git_remote} {args.main_ref} ({remote_main_sha})"
            )

        # 2. Read-only preflight: verify GITHUB_SHA has not been superseded by a newer deployed commit
        if local_test_dir:
            state_path = os.path.join(local_test_dir, ".last-deployed-commit.json")
            last_deployed = None
            if os.path.exists(state_path):
                with open(state_path, "r", encoding="utf-8") as f:
                    last_deployed = json.load(f)
        else:
            state_path = f"{remote_opt_dir}/.last-deployed-commit.json"
            last_deployed = read_last_deployed_state_remote(args.ssh_target, ssh_opts, state_path)

        if isinstance(last_deployed, dict):
            if not local_test_dir and last_deployed.get('deployState') == 'pending':
                raise RuntimeError('Previous rollout still pending verification')
            prev_sha = str(last_deployed.get("gitSha") or "").strip().lower()
            if prev_sha and prev_sha != github_sha and is_git_ancestor(repo_root, github_sha, prev_sha):
                raise RuntimeError(
                    f"Superseded deploy rejected before first remote write: SHA {github_sha} "
                    f"is an ancestor of already-deployed SHA {prev_sha}"
                )

        # 3. Read-only preflight under deploy lock for EVERY deploy (even when initial android_changed=false):
        #    recompute live Android release eligibility and validate Gate 5 CI gate for this exact SHA!
        if local_test_dir:
            local_build_dir = os.path.join(local_test_dir, "android-build")
            baseline_file = os.path.join(local_build_dir, ".last-published-android.json")
            live_detect = run_detect_android_changes(repo_root, baseline_file=baseline_file)
        else:
            live_detect = run_detect_android_changes(
                repo_root,
                ssh_target=args.ssh_target,
                ssh_opts_str=ssh_opts_str,
                remote_build_dir=remote_build_dir,
            )

        live_changed = live_detect.get("android_changed", "")
        live_status = live_detect.get("baseline_status", "")
        live_ver_code_raw = live_detect.get("published_version_code", "")
        live_ver_code = int(live_ver_code_raw) if live_ver_code_raw.isdigit() else 0
        eff_offset_raw = (os.environ.get("ANDROID_VERSION_CODE_OFFSET") or "").strip() or live_detect.get("version_code_offset", "")
        eff_override_raw = (os.environ.get("ANDROID_VERSION_CODE_OVERRIDE") or "").strip() or live_detect.get("version_code_override", "")
        cur_ver_code = read_gradle_version_code(
            repo_root,
            offset_raw=eff_offset_raw,
            override_raw=eff_override_raw,
        )

        if live_status == "published" and live_ver_code > 0:
            if cur_ver_code < live_ver_code:
                raise RuntimeError(
                    f"Stale workflow rejected under deploy lock (versionCode {cur_ver_code} < live {live_ver_code})"
                )
            if cur_ver_code == live_ver_code and live_changed == "true":
                raise RuntimeError(
                    f"Same-versionCode release with different Android source rejected under deploy lock (versionCode={cur_ver_code})"
                )

        android_ci_result = (args.android_ci_result or "").strip()
        android_ci_sha = (args.android_ci_sha or "").strip().lower()
        need_android_release = (live_changed == "true")

        if need_android_release:
            if android_ci_result != "success" or android_ci_sha != github_sha:
                raise RuntimeError(
                    f"Android release required under deploy lock (live android_changed=true), "
                    f"but Gate 5 android-build-ci did not succeed for exact SHA {github_sha} "
                    f"(result={android_ci_result!r}, verified_sha={android_ci_sha!r}); aborting before remote writes"
                )

        # 4. FINAL ADMISSION GATE (R3-B4):
        #    Recheck origin/main SHA AFTER all read-only preflight completes and verify lock ownership
        #    IMMEDIATELY before publishing fencing metadata or admitting the first mutating operation!
        rechecked_main_sha = query_remote_main_sha(repo_root, args.git_remote, args.main_ref)
        if github_sha != rechecked_main_sha:
            raise RuntimeError(
                f"Stale deploy rejected before first remote write: {args.git_remote} {args.main_ref} "
                f"advanced during preflight ({github_sha} != {rechecked_main_sha})"
            )
        lock_ctx.assert_locked()

        # 5. Admission gate passed -> NOW publish fencing metadata (.deploy.lock.owner.json)
        #    before the first deployment state write, file sync, or service rollout.
        lock_ctx.publish_fence()
        lock_ctx.assert_locked()

        # 6. Perform fenced rollout & record deployed commit (pending until Gate 6 live probes pass)
        rollout_id = (args.rollout_id or "").strip() or f"ci-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{uuid.uuid4().hex[:8]}"
        prev_verified = None
        if isinstance(last_deployed, dict):
            if last_deployed.get("deployState") == "verified" or (last_deployed.get("gitSha") and last_deployed.get("deployState") != "pending"):
                prev_verified = last_deployed
            elif isinstance(last_deployed.get("lastVerified"), dict):
                prev_verified = last_deployed.get("lastVerified")
        deployed_payload = {
            "gitSha": github_sha,
            "rolloutId": rollout_id,
            "deployState": "pending",
            "lastVerified": prev_verified,
            "deployedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "liveAndroidChanged": need_android_release,
        }
        if local_test_dir:
            lock_ctx.assert_locked()
            atomic_write_json(
                os.path.join(local_test_dir, "synced-web-marker.json"),
                {
                    "gitSha": github_sha,
                    "liveAndroidChanged": need_android_release,
                    "lockToken": lock_ctx.token,
                },
            )
            lock_ctx.assert_locked()
            atomic_write_json(state_path, deployed_payload)
            if need_android_release:
                lock_ctx.assert_locked()
                atomic_write_json(
                    os.path.join(local_test_dir, "released-android-marker.json"),
                    {
                        "gitSha": github_sha,
                        "versionCode": cur_ver_code,
                        "androidFingerprint": live_detect.get("android_fingerprint", ""),
                    },
                )
            else:
                # R3-B1: Even when signing/rebuilding is unnecessary, reconcile any pending Android finalization journal!
                reconciled = reconcile_pending_android_journal_local(
                    repo_root,
                    build_dir=local_build_dir,
                    share_id=share_id,
                    pingvin_db=pingvin_db,
                    uploads_dir=pingvin_uploads_dir,
                    lock_ctx=lock_ctx,
                )
                if not reconciled:
                    print(
                        f"Live Android baseline matches checkout under deploy lock (versionCode={cur_ver_code}); "
                        "skipping redundant Android build & release."
                    )
            print(f"[LOCAL-DEPLOY OK] sha={github_sha} live_android_changed={str(need_android_release).lower()}")
            return 0

        try:
            sync_and_rollout_remote(
                repo_root, args.ssh_target, ssh_opts, remote_opt_dir,
                lock_ctx=lock_ctx, recreate_caddy=bool(args.recreate_caddy), pending=deployed_payload,
            )
            lock_ctx.assert_locked()
            if need_android_release and not args.skip_android_release:
                bash_bin = resolve_bash_bin()
                rel_script = normalize_path_for_bash(os.path.join(repo_root, "scripts", "release-android.sh"))
                rel_env = dict(os.environ)
                rel_env["SSH_TARGET"] = args.ssh_target
                rel_env["SSH_OPTS"] = ssh_opts_str
                rel_env["DEPLOY_DIR"] = remote_opt_dir
                rel_env["REMOTE_BUILD_DIR"] = remote_build_dir
                rel_env["ANDROID_APP_SHARE_ID"] = share_id
                rel_env["ANDROID_SOURCE_FINGERPRINT"] = live_detect.get("android_fingerprint", "")
                rel_env["ANDROID_SOURCE_TREE"] = live_detect.get("android_tree", "")
                rel_env["ANDROID_RELEASE_SCRIPTS_HASH"] = live_detect.get("release_scripts_hash", "")
                rel_env["ANDROID_SOURCE_GIT_SHA"] = github_sha
                rel_env["DEPLOY_LOCK_PATH"] = lock_ctx.lock_path
                rel_env["DEPLOY_LOCK_TOKEN"] = lock_ctx.token
                subprocess.run([bash_bin, rel_script], check=True, env=rel_env)
            else:
                # R3-B1: Reconcile pending Android finalization even without a rebuild.
                reconciled = reconcile_pending_android_journal_remote(
                    repo_root, ssh_target=args.ssh_target, ssh_opts=ssh_opts,
                    remote_build_dir=remote_build_dir, share_id=share_id,
                    pingvin_db=pingvin_db, uploads_dir=pingvin_uploads_dir, lock_ctx=lock_ctx,
                )
                if not reconciled:
                    print(f"Skipping redundant Android build & release (versionCode={cur_ver_code}).")
        except BaseException:
            # Gate 6 will not run on a failed step. Never reacquire the lock held here.
            lock_ctx.assert_locked()
            active = read_last_deployed_state_remote(args.ssh_target, ssh_opts, state_path) or {}
            if (active.get('deployState') == 'pending' and active.get('rolloutId') == rollout_id
                    and active.get('gitSha') == github_sha):
                rollback_locked(args.ssh_target, ssh_opts, remote_opt_dir, rollout_id, lock_ctx)
            raise
        return 0


def mark_deploy_verified(args) -> int:
    github_sha = (args.github_sha or os.environ.get("GITHUB_SHA", "")).strip().lower()
    rollout_id = (args.rollout_id or "").strip()
    if not re.match(r"^[0-9a-f]{40}$", github_sha):
        raise ValueError(f"Invalid --github-sha for --mark-verified: {github_sha!r}")
    remote_opt_dir = args.remote_opt_dir.rstrip("/")
    local_test_dir = (args.local_test_dir or "").strip()
    if local_test_dir:
        state_path = os.path.join(local_test_dir, ".last-deployed-commit.json")
        verified_path = os.path.join(local_test_dir, ".last-verified-commit.json")
        with LocalExclusiveLock(os.path.join(local_test_dir, ".deploy.lock")):
            if not os.path.exists(state_path):
                raise RuntimeError("Cannot mark verified: missing pending deploy state")
            with open(state_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if str(data.get("gitSha") or "").strip().lower() != github_sha:
                raise RuntimeError(f"Cannot mark verified: SHA mismatch ({data.get('gitSha')} != {github_sha})")
            if rollout_id and str(data.get("rolloutId") or "").strip() != rollout_id:
                raise RuntimeError(f"Cannot mark verified: rolloutId mismatch ({data.get('rolloutId')} != {rollout_id})")
            if data.get("deployState") != "pending":
                raise RuntimeError(f"Cannot mark verified: deployState is {data.get('deployState')!r}, expected 'pending'")
            now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            verified = {
                "gitSha": github_sha,
                "rolloutId": data.get("rolloutId") or rollout_id,
                "deployState": "verified",
                "verifiedAt": now_iso,
                "deployedAt": data.get("deployedAt") or now_iso,
            }
            atomic_write_json(verified_path, verified)
            atomic_write_json(state_path, verified)
        return 0

    if not rollout_id:
        raise ValueError("--rollout-id is required for remote --mark-verified to bind Gate 6 evidence to one rollout")
    ssh_opts_str = (
        args.ssh_opts
        or os.environ.get("SSH_OPTS")
        or f"-o StrictHostKeyChecking=yes -o UserKnownHostsFile={os.path.expanduser('~/.ssh/known_hosts')} -o BatchMode=yes -o ConnectTimeout=20"
    )
    ssh_opts = shlex.split(ssh_opts_str)
    state_path = f"{remote_opt_dir}/.last-deployed-commit.json"
    verified_path = f"{remote_opt_dir}/.last-verified-commit.json"
    with RemoteSshDeployLock(args.ssh_target, ssh_opts, f"{remote_opt_dir}/.deploy.lock") as lock_ctx:
        lock_ctx.publish_fence()
        cur = read_last_deployed_state_remote(args.ssh_target, ssh_opts, state_path) or {}
        if str(cur.get("gitSha") or "").strip().lower() != github_sha:
            raise RuntimeError(f"Cannot mark verified: live deploy state SHA ({cur.get('gitSha')}) != {github_sha}")
        if str(cur.get("rolloutId") or "").strip() != rollout_id:
            raise RuntimeError(f"Cannot mark verified: live rolloutId ({cur.get('rolloutId')}) != {rollout_id}")
        if cur.get("deployState") not in ("pending", "verified"):
            raise RuntimeError(f"Cannot mark verified: live deployState is {cur.get('deployState')!r}, expected 'pending'")
        if cur.get("deployState") == "pending":
            # Gate 6 ran outside the lease. Recheck the live container after binding
            # this pending rollout, before either verified file or snapshot cleanup.
            lock_ctx.assert_locked()
            try:
                subprocess.run([resolve_ssh_bin(), *ssh_opts, args.ssh_target,
                                f"cd {shlex.quote(remote_opt_dir)} && python3 -B scripts/pet_runtime.py verify"],
                               stdin=subprocess.DEVNULL, check=True)
            except subprocess.CalledProcessError:
                rollback_locked(args.ssh_target, ssh_opts, remote_opt_dir, rollout_id, lock_ctx)
                raise
        # Pin the prev-stable slots BEFORE marking verified: a failure leaves the rollout
        # pending with its snapshot and rollback tags, and this entry point can be rerun.
        # The rollback tags go only in the cleanup below, after both verified records.
        # A rollout already verified here resumes an interrupted earlier run.
        run_storage_remote(args.ssh_target, ssh_opts, remote_opt_dir, lock_ctx, REMOTE_SETTLE_SCRIPT,
                           rolloutId=rollout_id, gitSha=github_sha)
        lock_ctx.assert_locked()
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        verified = {
            "gitSha": github_sha,
            "rolloutId": rollout_id,
            "deployState": "verified",
            "verifiedAt": cur.get("verifiedAt") or now_iso,
            "deployedAt": cur.get("deployedAt") or now_iso,
        }
        write_last_deployed_state_remote(
            args.ssh_target,
            ssh_opts,
            verified_path,
            verified,
            lock_path=lock_ctx.lock_path,
            lock_token=lock_ctx.token,
        )
        write_last_deployed_state_remote(
            args.ssh_target,
            ssh_opts,
            state_path,
            verified,
            lock_path=lock_ctx.lock_path,
            lock_token=lock_ctx.token,
        )
        run_storage_remote(args.ssh_target, ssh_opts, remote_opt_dir, lock_ctx, REMOTE_CLEANUP_BACKUP_SCRIPT,
                           rolloutId=rollout_id, gitSha=github_sha)
    print(f"[DEPLOY VERIFIED] sha={github_sha} rollout={rollout_id} state=verified")
    return 0


def rollback_deploy_rollout(args) -> int:
    rollout_id = (args.rollout_id or "").strip()
    if not rollout_id:
        raise ValueError("--rollout-id is required for --rollback-rollout")
    remote_opt_dir = args.remote_opt_dir.rstrip("/")
    ssh_opts_str = (
        args.ssh_opts
        or os.environ.get("SSH_OPTS")
        or f"-o StrictHostKeyChecking=yes -o UserKnownHostsFile={os.path.expanduser('~/.ssh/known_hosts')} -o BatchMode=yes -o ConnectTimeout=20"
    )
    ssh_opts = shlex.split(ssh_opts_str)
    with RemoteSshDeployLock(args.ssh_target, ssh_opts, f"{remote_opt_dir}/.deploy.lock") as lock_ctx:
        lock_ctx.publish_fence()
        rollback_locked(args.ssh_target, ssh_opts, remote_opt_dir, rollout_id, lock_ctx)
    return 0


def rollback_locked(ssh_target, ssh_opts, remote_opt_dir, rollout_id, lock_ctx):
    lock_ctx.assert_locked()
    payload = {'optDir': remote_opt_dir, 'rolloutId': rollout_id,
               'lockPath': lock_ctx.lock_path, 'lockToken': lock_ctx.token}
    rb_b64 = base64.b64encode(json.dumps(payload).encode('utf-8')).decode('ascii')
    subprocess.run(
        [resolve_ssh_bin(), *ssh_opts, ssh_target, f"python3 -B -c {shlex.quote(REMOTE_ROLLBACK_ROLLOUT_SCRIPT)} {shlex.quote(rb_b64)}"],
        check=True,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Locked Auto-CD deploy orchestrator for Mikan Hub")
    parser.add_argument("--repo", default=os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    parser.add_argument("--github-sha", default=os.environ.get("GITHUB_SHA", ""))
    parser.add_argument("--git-remote", default="origin")
    parser.add_argument("--main-ref", default="refs/heads/main")
    parser.add_argument("--android-ci-result", default=os.environ.get("ANDROID_CI_RESULT", ""))
    parser.add_argument("--android-ci-sha", default=os.environ.get("ANDROID_CI_VERIFIED_SHA", ""))
    parser.add_argument("--ssh-target", default="")
    parser.add_argument("--ssh-opts", default="")
    parser.add_argument("--remote-opt-dir", default=os.environ.get("DEPLOY_DIR", "/opt/orange-hub"))
    parser.add_argument("--android-share-id", default=os.environ.get("ANDROID_APP_SHARE_ID", "orange-hub-android"))
    parser.add_argument("--pingvin-db", default="")
    parser.add_argument("--pingvin-uploads-dir", default="")
    parser.add_argument("--local-test-dir", default="")
    parser.add_argument("--rollout-id", default="", help="Immutable rollout token binding pending -> verified or rollback")
    parser.add_argument("--recreate-caddy", action="store_true", help="Force-recreate Caddy (explicit maintenance window)")
    parser.add_argument("--skip-android-release", action="store_true", help="Deploy web/Caddy only; pause Android release")
    parser.add_argument("--mark-verified", action="store_true", help="Promote pending deploy state to verified after Gate 6")
    parser.add_argument("--rollback-rollout", action="store_true", help="Restore previous verified config & images after Gate 6 failure")
    args = parser.parse_args()
    if args.rollback_rollout:
        return rollback_deploy_rollout(args)
    if args.mark_verified:
        return mark_deploy_verified(args)
    return run_locked_deploy(args)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
