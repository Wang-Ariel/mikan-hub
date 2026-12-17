"""Shared manual/CI pet runtime. Only invoke host operations under the deploy lock."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


PET = Path('contrib/pet-review')
FILES = ('Dockerfile', 'Dockerfile.dockerignore', 'compose.yml', 'requirements.txt',
         'worker.py', 'features.py', 'recognition.py')
MODELS = {
    'yolov10n': 'a77dd863933f184a19e84361c64b788228a7c7dacc2c78939239a96ad3efca3b',
    'dinov2-small': '83141175ec78b4ff9a2bb58a4c7c264ba0054d1c2e122e5a8114b79a8d4179ea',
}
ACTIVE = '.pet-runtime'
DOCKER = ['sudo', 'docker']
COMPOSE_ENV = ('PET_MODEL_PATH=./.pet-models\nPET_BUILD_CONTEXT=./.pet-runtime\n'
               'ORANGE_HUB_PET_OVERLAY=managed\n')
# Only the staged, managed base gets this required interpolation. It travels with
# docker-compose.yml through swap/rollback; neither .env nor user overrides change.
GUARD = ('x-pet-runtime: "${ORANGE_HUB_PET_OVERLAY:?Use python3 -B scripts/pet_runtime.py '
         'reload-family-hub instead of bare compose}"')


def archive():
    # No untracked files, local models, node_modules or Windows line-ending conversion.
    subprocess.run(['git', '-c', 'core.autocrlf=false', 'archive', '--format=tar', 'HEAD',
                    'family-hub', 'scripts/pet_runtime.py', *((PET / f).as_posix() for f in FILES)],
                   cwd=Path(__file__).resolve().parents[1], check=True)


def check_models(root):
    models = root / '.pet-models'
    if models.is_symlink() or not models.is_dir() or models.stat().st_mode & 0o077:
        raise ValueError('Private model directory required (0700)')
    expected = {Path(name) / 'onnx/model.onnx' for name in MODELS}
    actual = set()
    for p in models.rglob('*'):
        if p.is_symlink() or not (p.is_file() or p.is_dir()):
            raise ValueError('Unexpected model entry')
        if p.is_file():
            actual.add(p.relative_to(models))
    if actual != expected:
        raise ValueError('Expected only the two ONNX models')
    for name, digest in MODELS.items():
        h = hashlib.sha256()
        with (models / name / 'onnx/model.onnx').open('rb') as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b''):
                h.update(chunk)
        if h.hexdigest() != digest:
            raise ValueError('Model checksum mismatch')


def check_mount(root):
    fmt = '{{range .Mounts}}{{if eq .Destination "/models"}}{{.Source}}:{{.RW}}{{end}}{{end}}'
    mounted = subprocess.check_output(DOCKER + ['inspect', '-f', fmt, 'home-family-hub'],
                                      stdin=subprocess.DEVNULL, text=True).strip()
    target = root / ACTIVE
    if target.is_symlink() or (target.exists() and not (target / PET / 'compose.yml').is_file()):
        raise ValueError('Unmanaged pet runtime')
    expected = str(root / '.pet-models') + ':false' if target.exists() else ''
    if mounted != expected:
        raise ValueError('Pet runtime mount drift; refusing deployment. Restore the verified image and '
                         'read-only .pet-models bind under the deploy lock; do not remove the marker or runtime.')


def requires_snapshot(root):
    return (root / ACTIVE).exists() or (root / '.pet-review-enabled').exists()


SERVICES = (('family-hub', 'hub'), ('pingvin-share', 'pingvin'))


def snapshot_images(root, backup):
    # A missing service is a legitimate baseline only for a non-pet rollout.
    # A Docker error is not proof of absence; list first and inspect present services strictly.
    names = subprocess.check_output(DOCKER + ['ps', '--format', '{{.Names}}'],
                                    stdin=subprocess.DEVNULL, text=True).splitlines()
    images = {}
    for service, prefix in SERVICES:
        name = 'home-' + service
        image_id = tag = ''
        if name in names:
            info = subprocess.check_output(DOCKER + ['inspect', '-f', '{{.Image}} {{.Config.Image}}', name],
                                           stdin=subprocess.DEVNULL, text=True)
            image_id, tag = info.strip().split()
        images[prefix + 'ImageId'] = image_id
        images[prefix + 'ImageTag'] = tag
    if requires_snapshot(root) and not all(images.values()):
        raise RuntimeError('Cannot capture all rollback images')
    (backup / 'prev-images.json').write_text(json.dumps(images), encoding='utf-8')


def opted_in(root):
    flag = root / '.pet-review-enabled'
    if flag.is_symlink() or (flag.exists() and (not flag.is_file() or flag.read_bytes().strip() != b'true')):
        raise ValueError('Invalid pet opt-in marker')
    return flag.exists()


def prepare(root, cand, backup, immich):
    enabled = opted_in(root)
    if requires_snapshot(root) or (root / ACTIVE).is_symlink():
        check_mount(root)
    if enabled:
        if immich != 'true':
            raise ValueError('Pet review requires Immich')
        check_models(root)
        # A dedicated context is necessary even with Dockerfile.dockerignore:
        # classic Docker builders otherwise send the entire private deployment root.
        staged = cand / ACTIVE
        staged.mkdir(mode=0o700)
        (staged / 'compose.env').write_bytes(COMPOSE_ENV.encode('ascii'))
        for name in FILES:
            src = cand / PET / name
            if src.is_symlink() or not src.is_file():
                raise ValueError('Missing pet runtime file')
            (staged / PET).mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, staged / PET / name)
        hub = cand / 'family-hub'
        if hub.is_symlink() or any(p.is_symlink() for p in hub.rglob('*')):
            raise ValueError('Unexpected link in build context')
        shutil.copytree(hub, staged / 'family-hub')
        base = cand / 'docker-compose.yml'
        if base.is_symlink() or not base.is_file():
            raise ValueError('Missing candidate Compose file')
        with base.open('a', encoding='utf-8') as f:
            f.write('\n' + GUARD + '\n')
    # Keep the restore implementation even when the old scripts predate this feature.
    shutil.copy2(__file__, backup / 'pet_runtime.py')
    (backup / 'pet-state').write_text('on' if (root / ACTIVE).exists() else 'off')


def switch(root, cand, backup):
    if (root / ACTIVE).exists():
        (root / ACTIVE).rename(backup / ACTIVE)
    if (cand / ACTIVE).exists():
        (cand / ACTIVE).rename(root / ACTIVE)


def restore(root, backup):
    old = (backup / 'pet-state').read_text()
    if old not in ('on', 'off'):
        raise ValueError('Missing pet rollback state')
    if old == 'on' and not (backup / ACTIVE).exists():
        if not (root / ACTIVE / PET / 'compose.yml').is_file():
            raise ValueError('Missing previous runtime')
        return  # switch did not start, or the old directory has already been restored
    if (root / ACTIVE).exists():
        (root / ACTIVE).rename(backup / 'failed-pet-runtime')
    if old == 'on':
        (backup / ACTIVE).rename(root / ACTIVE)


def previous_images(root, backup):
    previous = json.loads((backup / 'prev-images.json').read_text(encoding='utf-8'))
    for _, prefix in SERVICES:
        image, tag = previous[prefix + 'ImageId'], previous[prefix + 'ImageTag']
        if bool(image) != bool(tag) or (not image and requires_snapshot(root)):
            raise RuntimeError('Incomplete rollback snapshot')
    return previous


def verify_restore(root, backup):
    previous = previous_images(root, backup)
    if requires_snapshot(root):
        check_mount(root)
    for service, prefix in SERVICES:
        expected = previous[prefix + 'ImageId']
        container = 'home-' + service
        if not expected:
            running = subprocess.check_output(DOCKER + ['ps', '--format', '{{.Names}}'],
                                              stdin=subprocess.DEVNULL, text=True).splitlines()
            if container in running:
                raise RuntimeError('Unexpected running service after rollback')
            continue
        actual = subprocess.check_output(DOCKER + ['inspect', '-f', '{{.Image}}:{{.State.Running}}', container],
                                         stdin=subprocess.DEVNULL, text=True).strip()
        if actual != expected + ':true':
            raise RuntimeError('Rollback image mismatch; keep the snapshot for recovery')


def restore_services(root, backup):
    restore(root, backup)
    previous = previous_images(root, backup)
    present, absent = [], []
    for service, prefix in SERVICES:
        image = previous[prefix + 'ImageId']
        if image:
            subprocess.run(DOCKER + ['tag', image, previous[prefix + 'ImageTag']],
                           cwd=root, stdin=subprocess.DEVNULL, check=True)
            present.append(service)
        else:
            absent.append(service)
    cmd = compose(root)
    if absent:
        subprocess.run(cmd + ['stop', *absent], cwd=root, stdin=subprocess.DEVNULL, check=True)
    if present:
        subprocess.run(cmd + ['up', '-d', '--no-build', '--no-deps', *present],
                       cwd=root, stdin=subprocess.DEVNULL, check=True)
    verify_restore(root, backup)


def restore_pending(root, rollout_id):
    # Only after successful service recovery and while holding the matching deploy lock.
    state = root / '.last-deployed-commit.json'
    cur = json.loads(state.read_text(encoding='utf-8'))
    if not rollout_id or cur.get('rolloutId') != rollout_id or cur.get('deployState') != 'pending':
        raise RuntimeError('Refusing to restore another rollout')
    previous = cur.get('lastVerified')
    if isinstance(previous, dict) and previous.get('gitSha'):
        tmp = state.with_suffix(f'.tmp.{os.getpid()}')
        with tmp.open('w', encoding='utf-8') as f:
            json.dump(previous, f, indent=2, sort_keys=True)
            f.write('\n')
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, state)
    else:
        state.unlink()  # first rollout: the previous baseline was no state file


def compose(root):
    if not (root / ACTIVE).is_dir():
        return DOCKER + ['compose']
    env_file = root / ACTIVE / 'compose.env'
    if not env_file.is_file():
        # Compatibility for restoring snapshots created before compose.env existed.
        env_file.write_text(COMPOSE_ENV, encoding='ascii')
    return DOCKER + ['compose', '--env-file', '.env', '--env-file', str(env_file),
                     '-f', 'docker-compose.yml', '-f', str(Path(ACTIVE) / PET / 'compose.yml')]


PROBE = '''
import os, sys
from pathlib import Path
sys.path.insert(0, '/opt/pet-review')
from worker import Encoder, Image, np
assert os.statvfs('/models').f_flag & os.ST_RDONLY
enc = Encoder(Path('/models'), Path('/tmp/test'))
x = enc.get(None, 'synthetic', decoded=Image.new('RGB', (208, 160), 'orange'))
y = enc.get(None, 'synthetic')
assert enc.hits == enc.misses == 1 and np.array_equal(x['features'], y['features'])
assert all(s.get_session_options().intra_op_num_threads == 1 for s in enc.sessions)
'''


def probe(root):
    if not (root / ACTIVE).is_dir():
        return
    tags = subprocess.check_output(compose(root) + ['config', '--images'], cwd=root,
                                   stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True).splitlines()
    tag, = [t for t in tags if t.endswith('-family-hub-pet:local')]
    subprocess.run(DOCKER + ['run', '--pull=never', '--rm', '--network=none', '--read-only',
                             '--tmpfs', '/tmp:size=64m', '--cpus=1', '--memory=1400m', '--memory-swap=1400m',
                             '--mount', f'type=bind,src={root / ".pet-models"},dst=/models,readonly',
                             '-e', 'OPENBLAS_NUM_THREADS=1', '-e', 'OMP_NUM_THREADS=1', '-e', 'MKL_NUM_THREADS=1',
                             tag, 'nice', '-n', '10', 'timeout', '90', '/opt/pet-env/bin/python', '-B', '-c', PROBE],
                   cwd=root, stdin=subprocess.DEVNULL, check=True)


# Run against the live image and its actual process environment, not a fresh
# compose run. Only exit codes cross the boundary, even on module/DB errors.
LIVE_CHECK = r'''
const env = process.env;
const [pets, provider] = process.argv.slice(1);
async function check() {
  const port = Number(env.PORT || 3100);
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/family/health`,
        { redirect: 'error', signal: AbortSignal.timeout(1500) });
      const body = await res.json();
      if (res.status === 200 && body.ok === true && body.service === 'family-hub') break;
    } catch {}
    if (attempt >= 9) return 10;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if ((pets === 'on' || provider !== 'off') && (env.ENABLE_IMMICH || '').trim().toLowerCase() !== 'true') return 14;
  if (pets === 'on') {
    const fs = require('node:fs');
    if (env.PET_MODEL_DIR !== '/models' || env.PET_REVIEW_DIR !== '/opt/pet-review' ||
        env.PET_PYTHON !== '/opt/pet-env/bin/python' || require('./album-review').petReady() !== true) return 11;
    fs.accessSync(env.PET_PYTHON, fs.constants.X_OK);
    for (const file of ['worker.py', 'recognition.py', 'features.py']) {
      fs.accessSync(`${env.PET_REVIEW_DIR}/${file}`, fs.constants.R_OK);
    }
  }
  if (env.VISION_PROVIDER !== provider) return 12;
  if (provider !== 'off') {
    const vision = require('./vision-picker');
    if (typeof vision.createPicker !== 'function') return 12;
    vision.pricing(env);
    const db = new (require('node:sqlite').DatabaseSync)(env.HUB_DB_PATH, { readOnly: true });
    try {
      const stored = db.prepare("SELECT v FROM app_kv WHERE k='vision'").get();
      if (vision.loadConfig(stored, env).config.provider === 'off') return 12;
    } finally { db.close(); }
  }
  return 0;
}
check().then(code => process.exit(code), () => process.exit(13));
'''


def runtime_settings(root):
    enabled = opted_in(root)
    if enabled != (root / ACTIVE).is_dir():
        raise ValueError('Pet marker/runtime mismatch; use a full locked deployment for enable/disable')
    check_mount(root)
    if enabled:
        env = root / ACTIVE / 'compose.env'
        if (env.is_symlink() or not env.is_file() or env.read_bytes() != COMPOSE_ENV.encode('ascii')
                or GUARD not in (root / 'docker-compose.yml').read_text(encoding='utf-8').splitlines()):
            raise ValueError('Missing managed Compose guard; use a full locked deployment')
        check_models(root)
    # Resolve interpolation exactly as Compose does. Never log the rendered
    # configuration, parser diagnostics, or pass any unvalidated values to exec.
    result = subprocess.run(compose(root) + ['config', '--format', 'json'], cwd=root,
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=30, check=True)
    hub = json.loads(result.stdout)['services']['family-hub']
    env = hub['environment']
    provider = env.get('VISION_PROVIDER')
    if provider not in ('off', 'openai', 'azure'):
        raise ValueError('Missing or invalid Vision provider')
    if (enabled or provider != 'off') and env.get('ENABLE_IMMICH', '').strip().lower() != 'true':
        raise ValueError('Photo runtime requires Immich')
    if enabled:
        mounts = [v for v in hub['volumes'] if v['target'] == '/models']
        if (not hub.get('image', '').endswith('-family-hub-pet:local') or len(mounts) != 1
                or mounts[0].get('source') != str(root / '.pet-models') or mounts[0].get('read_only') is not True):
            raise ValueError('Invalid managed pet overlay')
    return 'on' if enabled else 'off', provider


def verify(root):
    pets, provider = runtime_settings(root)
    result = subprocess.run(DOCKER + ['exec', 'home-family-hub', 'node', '-e', LIVE_CHECK, pets, provider],
                            cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=30)
    if result.returncode:
        reason = {10: 'health', 11: 'pet readiness', 12: 'Vision configuration', 14: 'Immich disabled'}.get(
            result.returncode, 'runtime module, model files or configuration')
        raise RuntimeError('Live family-hub verification failed: ' + reason)


def reload_family_hub(root):
    # Existing Linux host lock shared with Auto-CD and deploy.sh. Never create a
    # second lock, change rollout state, or attempt an implicit drift repair.
    import fcntl
    lock = root / '.deploy.lock'
    if lock.is_symlink() or not lock.is_file():
        raise ValueError('Pre-provisioned deploy lock required')
    with lock.open('rb') as fp:
        fcntl.flock(fp, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = json.loads((root / '.last-deployed-commit.json').read_bytes())
        if state.get('deployState') != 'verified':
            raise RuntimeError('Reload requires a verified deployment; finish or roll back the pending rollout')
        runtime_settings(root)
        probe(root)
        # Recreate from the deployed local image only; never build from live data.
        subprocess.run(compose(root) + ['up', '-d', '--no-deps', '--no-build', '--pull', 'never',
                                        '--force-recreate', 'family-hub'], cwd=root,
                       stdin=subprocess.DEVNULL, capture_output=True, check=True)
        verify(root)


def main(action, *args):
    if action == 'archive':
        return archive()
    root = Path.cwd()
    if action == 'compose':
        os.execvp('sudo', compose(root) + list(args))
    if action == 'prepare':
        return prepare(root, Path(args[0]), Path(args[1]), args[2])
    if action == 'snapshot-images':
        return snapshot_images(root, Path(args[0]))
    if action == 'restore-services':
        return restore_services(root, Path(args[0]))
    if action == 'restore-pending':
        return restore_pending(root, args[0])
    if action == 'switch':
        return switch(root, Path(args[0]), Path(args[1]))
    if action == 'restore':
        return restore(root, Path(args[0]))
    if action == 'verify-restore':
        return verify_restore(root, Path(args[0]))
    if action == 'probe':
        return probe(root)
    if action == 'verify':
        return verify(root)
    if action == 'reload-family-hub':
        return reload_family_hub(root)
    raise ValueError('Unknown pet deployment action')


if __name__ == '__main__':
    main(*sys.argv[1:])
