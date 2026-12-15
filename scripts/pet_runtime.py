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
        raise ValueError('Pet runtime mount drift; refusing deployment')


def prepare(root, cand, backup, immich):
    check_mount(root)
    flag = root / '.pet-review-enabled'
    if flag.is_symlink() or (flag.exists() and (not flag.is_file() or flag.read_text().strip() != 'true')):
        raise ValueError('Invalid pet opt-in marker')
    if flag.exists():
        if immich != 'true':
            raise ValueError('Pet review requires Immich')
        check_models(root)
        # A dedicated context is necessary even with Dockerfile.dockerignore:
        # classic Docker builders otherwise send the entire private deployment root.
        staged = cand / ACTIVE
        staged.mkdir(mode=0o700)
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


def verify_restore(root, backup):
    check_mount(root)
    previous = json.loads((backup / 'prev-images.json').read_text())
    for container, key in [('home-family-hub', 'hubImageId'), ('home-pingvin-share', 'pingvinImageId')]:
        actual = subprocess.check_output(DOCKER + ['inspect', '-f', '{{.Image}}:{{.State.Running}}', container],
                                         stdin=subprocess.DEVNULL, text=True).strip()
        if actual != previous[key] + ':true':
            raise RuntimeError('Rollback image mismatch; keep the snapshot for recovery')


def compose(root):
    if not (root / ACTIVE).is_dir():
        return DOCKER + ['compose']
    return ['sudo', 'PET_MODEL_PATH=./.pet-models', 'PET_BUILD_CONTEXT=./' + ACTIVE,
            'docker', 'compose', '-f', 'docker-compose.yml', '-f', str(Path(ACTIVE) / PET / 'compose.yml')]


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
                                   stdin=subprocess.DEVNULL, text=True).splitlines()
    tag, = [t for t in tags if t.endswith('-family-hub-pet:local')]
    subprocess.run(DOCKER + ['run', '--pull=never', '--rm', '--network=none', '--read-only',
                             '--tmpfs', '/tmp:size=64m', '--cpus=1', '--memory=1400m', '--memory-swap=1400m',
                             '--mount', f'type=bind,src={root / ".pet-models"},dst=/models,readonly',
                             '-e', 'OPENBLAS_NUM_THREADS=1', '-e', 'OMP_NUM_THREADS=1', '-e', 'MKL_NUM_THREADS=1',
                             tag, 'nice', '-n', '10', 'timeout', '90', '/opt/pet-env/bin/python', '-B', '-c', PROBE],
                   cwd=root, stdin=subprocess.DEVNULL, check=True)


def main(action, *args):
    if action == 'archive':
        return archive()
    root = Path.cwd()
    if action == 'compose':
        os.execvp('sudo', compose(root) + list(args))
    if action == 'prepare':
        return prepare(root, Path(args[0]), Path(args[1]), args[2])
    if action == 'switch':
        return switch(root, Path(args[0]), Path(args[1]))
    if action == 'restore':
        return restore(root, Path(args[0]))
    if action == 'verify-restore':
        return verify_restore(root, Path(args[0]))
    if action == 'probe':
        return probe(root)
    if action == 'verify':
        return check_mount(root)
    raise ValueError('Unknown pet deployment action')


if __name__ == '__main__':
    main(*sys.argv[1:])
