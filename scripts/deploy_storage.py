"""Host-only storage guards. Sent with the admitted CI payload, before staging files."""
from contextlib import closing
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time


GIB = 1024 ** 3
MIN_FREE_PERCENT = 15
MIN_FREE_BYTES = 2 * GIB
KEEP_DATABASES = 5
CACHE_AGE = '168h'
IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}')
PREVIOUS = '.deploy-previous-images.json'


def docker(*args):
    # Never forward inspect output, builder diagnostics or image metadata to CI.
    return subprocess.run(['sudo', 'docker', *args], stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, check=True, timeout=90).stdout.strip()


def snapshot_ids(path):
    if path.is_symlink():
        raise ValueError('Invalid image snapshot')
    data = json.loads(path.read_bytes())
    ids = {key: data[key] for key in ('hubImageId', 'pingvinImageId')}
    if not all(i == '' or IMAGE_ID.fullmatch(i) for i in ids.values()):
        raise ValueError('Invalid rollback image ID')
    return ids


def clean_images(root, fence):
    # On the first upgrade there is no record of the old rollback IDs. Do not
    # guess from creation times, or issue an unscoped daemon-wide image prune.
    if not (root / PREVIOUS).is_file():
        return
    protected = set(snapshot_ids(root / PREVIOUS).values())
    for backup in root.glob('.deploy-rollback-*'):
        protected.update(snapshot_ids(backup / 'prev-images.json').values())
    containers = docker('ps', '--all', '--quiet', '--no-trunc').splitlines()
    if not containers:
        return
    used = docker('inspect', '--type', 'container', '--format', '{{.Image}}', *containers).splitlines()
    if len(used) != len(containers) or not all(IMAGE_ID.fullmatch(i) for i in used):
        raise ValueError('Incomplete container image list')
    protected.update(used)
    labels = json.loads(docker('inspect', '--type', 'container', '--format', '{{json .Config.Labels}}', 'home-family-hub'))
    project = labels['com.docker.compose.project']
    if not project or Path(labels['com.docker.compose.project.working_dir']).resolve() != root:
        raise ValueError('Unverified Compose project')
    dangling = docker('image', 'ls', '--quiet', '--no-trunc', '--filter', 'dangling=true',
                      '--filter', 'label=com.docker.compose.project=' + project)
    for image in sorted(set(dangling.splitlines()) - protected):
        if not IMAGE_ID.fullmatch(image):
            raise ValueError('Invalid dangling image ID')
        fmt = '[{{json .RepoTags}},{{json .RepoDigests}},{{json .Config.Labels}}]'
        tags, digests, meta = json.loads(docker('image', 'inspect', '--format', fmt, image))
        if (tags or digests or not meta or meta.get('com.docker.compose.project') != project
                or meta.get('com.docker.compose.service') not in ('family-hub', 'pingvin-share')):
            continue
        fence()
        # No force: Docker also refuses IDs acquired by a container since listing.
        docker('image', 'rm', '--no-prune', image)


def clean(root, fence):
    try:
        clean_images(root, fence)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        print('[storage] Image cleanup incomplete; uncertain images retained')
    fence()
    try:
        docker('builder', 'prune', '--force', '--filter', 'until=' + CACHE_AGE)
    except (OSError, subprocess.SubprocessError):
        print('[storage] Expired build cache cleanup incomplete')


def enough_space(path, reserve=0):
    total, _, free = shutil.disk_usage(path)
    return total > 0 and free - reserve >= MIN_FREE_BYTES and (free - reserve) * 100 >= total * MIN_FREE_PERCENT


def backup_sqlite(root, fence, sync_dir):
    # Fixed Compose bind: ./data/family-hub:/data/hub. Use the SQLite online
    # backup API (like .backup), never a file copy of the live WAL database.
    source = root / 'data/family-hub/family-hub.db'
    if source.is_symlink():
        raise RuntimeError('Unexpected family-hub database link')
    try:
        source.stat()
    except FileNotFoundError:
        if (not (root / '.last-deployed-commit.json').exists()
                and 'home-family-hub' not in docker('ps', '--all', '--format', '{{.Names}}').splitlines()):
            print('[storage] First installation: no family-hub database')
            return
        raise RuntimeError('Missing family-hub database; refusing upgrade') from None
    if not source.is_file() or source.resolve() != source:
        raise RuntimeError('Unexpected family-hub database location')
    fence()
    folder = root / '.backups/sqlite'
    for p in (folder.parent, folder):
        p.mkdir(mode=0o700, exist_ok=True)
        if p.is_symlink() or not p.is_dir():
            raise RuntimeError('Unsafe backup directory')
        p.chmod(0o700)
    deadline = time.monotonic() + 120

    def progress(status, remaining, total):
        if time.monotonic() > deadline:
            raise TimeoutError('SQLite backup timed out')

    with tempfile.TemporaryDirectory(dir=folder, prefix='.staging-') as stage:
        tmp = Path(stage) / 'snapshot.db'
        tmp.touch(mode=0o600, exist_ok=False)
        with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as src, \
                closing(sqlite3.connect(tmp)) as dst:
            src.execute('BEGIN')  # one snapshot for sizing and backup, even with concurrent writers
            pages = src.execute('PRAGMA page_count').fetchone()[0]
            size = pages * src.execute('PRAGMA page_size').fetchone()[0]
            if not size or not enough_space(folder, size):
                raise RuntimeError('Empty database or insufficient space for SQLite backup')
            src.backup(dst, pages=256, progress=progress)
            src.rollback()
            dst.execute('PRAGMA journal_mode=DELETE')
            if dst.execute('PRAGMA quick_check').fetchone() != ('ok',):
                raise RuntimeError('SQLite snapshot failed integrity check')
            dst.execute('SELECT 1 FROM app_kv LIMIT 1').fetchone()
        with tmp.open('rb+') as f:
            os.fsync(f.fileno())
        fence()
        dest = folder / f'family-hub-{time.time_ns():020d}.db'
        os.replace(tmp, dest)
        sync_dir(folder)
    old = sorted(p for p in folder.iterdir() if p != dest and not p.is_symlink() and p.is_file()
                 and re.fullmatch(r'family-hub-[0-9]{20}\.db', p.name))
    for p in old[:max(0, len(old) + 1 - KEEP_DATABASES)]:
        fence()
        p.unlink()
    sync_dir(folder)
    print('[storage] Consistent family-hub SQLite snapshot saved')


def preflight(root, fence, sync_dir):
    if not enough_space('/'):
        print('[storage] Low root disk space; attempting limited cleanup')
        clean(root, fence)
        if not enough_space('/'):
            raise RuntimeError(f'Root disk still below {MIN_FREE_PERCENT}% or {MIN_FREE_BYTES // GIB} GiB; free space before deploying')
    backup_sqlite(root, fence, sync_dir)
    if not enough_space('/'):
        raise RuntimeError('Insufficient root disk space after SQLite backup; refusing rollout')


def rollback_dir(root, rollout):
    backup = root / ('.deploy-rollback-' + rollout)
    if backup.is_symlink() or backup.parent != root:
        raise RuntimeError('Invalid rollback directory')
    return backup


def settle_rollout(root, rollout, sha, fence, sync_dir):
    # Runs before the rollout is marked verified, so a failure leaves it pending and the
    # standard entry point can simply be rerun. Also resumes a rollout already marked
    # verified whose snapshot is still there. Never removes the rollback tags: while the
    # rollout is pending it must stay able to roll back.
    state = json.loads((root / '.last-deployed-commit.json').read_bytes())
    if (state.get('rolloutId'), state.get('gitSha')) != (rollout, sha) or state.get('deployState') not in ('pending', 'verified'):
        raise RuntimeError('Settlement requires the matching pending or verified deployment record')
    backup = rollback_dir(root, rollout)
    if not backup.exists():
        if state.get('deployState') == 'verified':
            return  # settled and cleaned up already
        raise RuntimeError('Missing rollback snapshot for the pending rollout')
    # Retain the previous stable images across subsequent preflights, not just during
    # this rollout. The admitted pet_runtime (bootstrapped by the CI payload, and the same
    # code deploy.sh runs) records them in PREVIOUS, pins them with the managed prev-stable
    # tags. It leaves the snapshot intact on error.
    import pet_runtime
    pet_runtime.pin_prev_stable(root, backup, rollout, fence, sync_dir)


def cleanup_verified(root, rollout, sha, fence, sync_dir):
    for name in ('.last-deployed-commit.json', '.last-verified-commit.json'):
        state = json.loads((root / name).read_bytes())
        if (state.get('deployState'), state.get('rolloutId'), state.get('gitSha')) != ('verified', rollout, sha):
            raise RuntimeError('Cleanup requires matching verified deployment records')
    backup = rollback_dir(root, rollout)
    if backup.exists():
        settle_rollout(root, rollout, sha, fence, sync_dir)  # idempotent; never drop unsettled tags
        # Both records say verified: the rollback tags are no longer needed.
        import pet_runtime
        fence()
        pet_runtime.cleanup_rollback_tags(backup, rollout)
        fence()
        shutil.rmtree(backup)
    clean(root, fence)
