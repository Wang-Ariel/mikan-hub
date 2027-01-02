"""Shared manual/CI pet runtime. Only invoke host operations under the deploy lock."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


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


# Docker 29 with the containerd image store reclaims an image as soon as its last
# reference goes away, so a bare sha256 ID of the replaced image cannot be trusted
# at rollback time. Each rollout pins every running image with its own immutable tag
# in one fixed repository: mikan-hub-deploy-managed:rollback-<service>-<rollout>.
# Nothing else is tagged or recorded while the rollout is pending. A rollback removes
# only its own tags. After both verified records are written, settle_verified keeps
# the tag of each replaced image as that service's previous stable image (keptTags)
# and retires the tags no longer needed (retireTags) in PREVIOUS.
ROLLBACK_PREFIX = 'rollback-'
MANAGED_REPO = 'mikan-hub-deploy-managed'
ROLLBACK_BACKUP = '.deploy-rollback-'
# Shared by CI (deploy_storage.cleanup_verified) and deploy.sh.
PREVIOUS = '.deploy-previous-images.json'
VERIFIED = '.last-verified-commit.json'
VERIFIED_BACKUP = 'last-verified-backup.json'  # in the snapshot: the record before this rollout
TAG_UNSAFE = re.compile(r'[^A-Za-z0-9_.-]')
IMAGE_ID = re.compile(r'sha256:[0-9a-f]{64}')


def log(message):
    print(message, file=sys.stderr, flush=True)


def rollback_suffix(prefix, rollout_id):
    rid = str(rollout_id or '').strip()
    if not rid:
        raise ValueError('Missing rollout id for rollback image tags')
    head = ROLLBACK_PREFIX + prefix + '-'
    suffix = head + TAG_UNSAFE.sub('-', rid)
    if suffix != head + rid or len(suffix) > 128:
        # Keep distinct rollouts distinct after cleaning or shortening the ID.
        suffix = suffix[:115] + '-' + hashlib.sha256(rid.encode('utf-8')).hexdigest()[:12]
    return suffix


def rollback_ref(prefix, rollout_id):
    return f'{MANAGED_REPO}:' + rollback_suffix(prefix, rollout_id)


def rollout_of(backup, rollout_id=None):
    name = Path(backup).name
    derived = name[len(ROLLBACK_BACKUP):] if name.startswith(ROLLBACK_BACKUP) else ''
    if rollout_id and derived and rollout_id != derived:
        raise ValueError('Rollout id does not match the rollback snapshot directory')
    return rollout_id or derived


def image_id(ref):
    # '' only when Docker positively reports the reference missing. Any other failure,
    # and any answer that is not a single image ID, is an error rather than absence.
    found = subprocess.run(DOCKER + ['image', 'inspect', '--format', '{{.Id}}', ref],
                           stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if found.returncode == 0:
        value = (found.stdout or '').strip()
        if not IMAGE_ID.fullmatch(value):
            raise RuntimeError(f'Unexpected docker image inspect output for {ref}')
        return value
    if 'no such image' in (found.stderr or '').lower():
        return ''
    raise subprocess.CalledProcessError(found.returncode, found.args, found.stdout, found.stderr)


def container_image(service):
    image = subprocess.check_output(DOCKER + ['inspect', '-f', '{{.Image}}', 'home-' + service],
                                    stdin=subprocess.DEVNULL, text=True).strip()
    if not IMAGE_ID.fullmatch(image):
        raise RuntimeError(f'Unknown live {service} image')
    return image


def remove_owned_tag(ref, image):
    # Delete a temporary tag only while it still pins the image this deployment recorded.
    current = image_id(ref)
    if not current:
        log(f'[rollback] Temporary tag already absent: {ref}')
        return
    if current != image:
        raise RuntimeError(f'Temporary tag {ref} now points to another image; refusing to remove it')
    # No force: never delete an image a container still uses.
    subprocess.run(DOCKER + ['image', 'rm', '--no-prune', ref],
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True)


def snapshot_images(root, backup, rollout_id=None):
    # A missing service is a legitimate baseline only for a non-pet rollout.
    # A Docker error is not proof of absence; list first and inspect present services strictly.
    rid = rollout_of(backup, rollout_id)
    rollback_suffix('hub', rid)  # fail fast on a missing rollout id, before any Docker call
    names = subprocess.check_output(DOCKER + ['ps', '--format', '{{.Names}}'],
                                    stdin=subprocess.DEVNULL, text=True).splitlines()
    images, plan = {'rolloutId': rid}, []
    for service, prefix in SERVICES:
        image = tag = rollback = ''
        if 'home-' + service in names:
            info = subprocess.check_output(DOCKER + ['inspect', '-f', '{{.Image}} {{.Config.Image}}', 'home-' + service],
                                           stdin=subprocess.DEVNULL, text=True)
            image, tag = info.strip().split()
            if not IMAGE_ID.fullmatch(image):
                raise RuntimeError(f'Unknown running {service} image')
            rollback = rollback_ref(prefix, rid)
            plan.append((service, image, rollback))
        images.update({prefix + 'ImageId': image, prefix + 'ImageTag': tag, prefix + 'RollbackTag': rollback})
    if requires_snapshot(root) and not all(images[p + k] for _, p in SERVICES for k in ('ImageId', 'ImageTag')):
        raise RuntimeError('Cannot capture all rollback images')
    # Check every target before the first write: never overwrite an existing tag or a
    # production tag.
    production = {images[p + 'ImageTag'] for _, p in SERVICES}
    targets = [ref for _, _, ref in plan]
    if len(set(targets)) != len(targets):
        raise RuntimeError('Rollback tags of two services collide; refusing rollout')
    for service, _, ref in plan:
        if ref in production:
            raise RuntimeError(f'Rollback tag {ref} equals a production tag; refusing rollout')
        if image_id(ref):
            raise RuntimeError(f'Rollback tag {ref} already exists; refusing to overwrite it')
    pinned = []
    try:
        for service, image, ref in plan:
            try:
                subprocess.run(DOCKER + ['tag', image, ref], stdin=subprocess.DEVNULL, check=True)
                pinned.append((ref, image))
                pinned_id = image_id(ref)
            except (OSError, subprocess.SubprocessError) as error:
                raise RuntimeError(f'Cannot pin the {service} rollback image with tag {ref}; '
                                   'refusing rollout') from error
            if pinned_id != image:
                raise RuntimeError(f'Rollback tag {ref} does not resolve to the running {service} image')
        # restore_pending puts both state files back, even if only one verified record was
        # written before the rollback.
        verified = Path(root) / VERIFIED
        existed = verified.exists()
        saved = {'existed': existed, 'content': verified.read_text(encoding='utf-8') if existed else None}
        (backup / VERIFIED_BACKUP).write_text(json.dumps(saved), encoding='utf-8')
        (backup / 'prev-images.json').write_text(json.dumps(images), encoding='utf-8')
    except BaseException:
        # Without a snapshot file nothing else knows about these tags.
        for ref, image in pinned:
            try:
                remove_owned_tag(ref, image)
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                log(f'[rollback] ERROR: could not remove temporary tag {ref} ({error}); '
                    f'remove it manually with: docker image rm {ref}')
        raise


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


def load_snapshot(backup, rollout_id=None):
    previous = json.loads((Path(backup) / 'prev-images.json').read_text(encoding='utf-8'))
    keys = [prefix + 'RollbackTag' for _, prefix in SERVICES]
    # Legacy only without a rollout id and without any rollback tag key (snapshots written
    # before rollback tags). A partial, null or foreign entry is corrupt, never legacy.
    if not is_legacy(previous):
        rid = previous.get('rolloutId')
        if not isinstance(rid, str) or not rid or not all(key in previous for key in keys):
            raise RuntimeError('Corrupt rollback snapshot: incomplete rollback tag record')
        if rollout_of(backup, rid) != rid or (rollout_id and rollout_id != rid):
            raise RuntimeError('Rollback snapshot belongs to another rollout')
        production = {previous.get(prefix + 'ImageTag') for _, prefix in SERVICES}
        for _, prefix in SERVICES:
            image, tag, ref = (previous.get(prefix + k) for k in ('ImageId', 'ImageTag', 'RollbackTag'))
            if not isinstance(ref, str) or bool(ref) != bool(image) or (ref and (
                    ref != rollback_ref(prefix, rid) or ref in production)):
                raise RuntimeError('Invalid rollback tag in snapshot')
    for _, prefix in SERVICES:
        image, tag = previous[prefix + 'ImageId'], previous[prefix + 'ImageTag']
        if bool(image) != bool(tag) or (image and not IMAGE_ID.fullmatch(image)):
            raise RuntimeError('Incomplete rollback snapshot')
    return previous


def is_legacy(previous):
    return 'rolloutId' not in previous and not any(key.endswith('RollbackTag') for key in previous)


def previous_images(root, backup):
    previous = load_snapshot(backup)
    for _, prefix in SERVICES:
        if not previous[prefix + 'ImageId'] and requires_snapshot(root):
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
    # Keeps the rollback tags: callers remove them with cleanup_rollback_tags only after
    # Caddy and the deployment state are restored too, so an interrupted rollback can rerun.
    restore(root, backup)
    previous = previous_images(root, backup)
    legacy = is_legacy(previous)
    retag, absent = [], []
    # Validate every source before changing the first production tag.
    for service, prefix in SERVICES:
        image = previous[prefix + 'ImageId']
        if not image:
            absent.append(service)
            continue
        source = image if legacy else previous[prefix + 'RollbackTag']
        if legacy:
            log(f'[rollback] Legacy snapshot without a rollback tag for {service}; retagging by image ID')
        if image_id(source) != image:
            raise RuntimeError(f'Rollback source {source} is missing or no longer matches the previous '
                               f'{service} image; keep the snapshot for recovery')
        tag = previous[prefix + 'ImageTag']
        retag.append((service, source, tag, image_id(tag)))  # current target, for compensation
    done = []
    try:
        for _, source, tag, current in retag:
            subprocess.run(DOCKER + ['tag', source, tag], cwd=root, stdin=subprocess.DEVNULL, check=True)
            done.append((tag, current))
    except (OSError, subprocess.SubprocessError) as error:
        # Put already rewritten production tags back; the rollback tags stay for a retry.
        for tag, current in reversed(done):
            try:
                if current:
                    subprocess.run(DOCKER + ['tag', current, tag], cwd=root, stdin=subprocess.DEVNULL, check=True)
                else:
                    subprocess.run(DOCKER + ['image', 'rm', '--no-prune', tag], cwd=root,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True)
            except (OSError, subprocess.SubprocessError) as undo:
                log(f'[rollback] ERROR: could not put production tag {tag} back ({undo})')
        raise RuntimeError('Restoring production image tags failed; rollback tags kept, rerun the rollback') from error
    cmd = compose(root)
    if absent:
        subprocess.run(cmd + ['stop', *absent], cwd=root, stdin=subprocess.DEVNULL, check=True)
    if retag:
        subprocess.run(cmd + ['up', '-d', '--no-build', '--no-deps', *(service for service, *_ in retag)],
                       cwd=root, stdin=subprocess.DEVNULL, check=True)
    verify_restore(root, backup)


def remove_rollback_tags(previous):
    failed = []
    for _, prefix in SERVICES:
        ref = previous.get(prefix + 'RollbackTag')
        if not ref:
            continue
        try:
            remove_owned_tag(ref, previous[prefix + 'ImageId'])
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            log(f'[rollback] ERROR: could not remove temporary tag {ref} ({error})')
            failed.append(ref)
    if failed:
        raise RuntimeError('Temporary rollback tag cleanup incomplete; snapshot retained')


def cleanup_rollback_tags(backup, rollout_id=None):
    # Last step of a rollback, after services, Caddy and deployment state are restored.
    # Removes only this rollout's own tags. Idempotent: tags already gone are fine; a
    # moved tag is reported, never removed.
    remove_rollback_tags(load_snapshot(backup, rollout_id))


def fsync_dir(path):
    if hasattr(os, 'O_DIRECTORY'):  # the deployment hosts are Linux
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def write_atomic(path, text, fence=lambda: None, sync_dir=fsync_dir):
    path = Path(path)
    fence()
    with tempfile.TemporaryDirectory(dir=path.parent) as stage:
        tmp = Path(stage) / path.name
        with tmp.open('x', encoding='utf-8') as f:
            tmp.chmod(0o600)
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        fence()
        os.replace(tmp, path)
        sync_dir(path.parent)


def valid_entry(entry, prefix=''):
    return (isinstance(entry, dict) and set(entry) == {'tag', 'imageId'}
            and isinstance(entry['tag'], str) and entry['tag'].startswith(f'{MANAGED_REPO}:{ROLLBACK_PREFIX}{prefix}')
            and isinstance(entry['imageId'], str) and bool(IMAGE_ID.fullmatch(entry['imageId'])))


def load_previous(root):
    path = Path(root) / PREVIOUS
    if path.is_symlink():
        raise ValueError('Invalid previous image record')
    record = json.loads(path.read_bytes()) if path.exists() else {}
    kept, retire = record.get('keptTags', {}), record.get('retireTags', [])
    if (not isinstance(kept, dict) or not set(kept) <= {prefix for _, prefix in SERVICES}
            or not all(valid_entry(entry, prefix + '-') for prefix, entry in kept.items())
            or not isinstance(retire, list) or not all(valid_entry(entry) for entry in retire)
            or not all(record.get(prefix + 'ImageId', '') == '' or IMAGE_ID.fullmatch(record[prefix + 'ImageId'])
                       for _, prefix in SERVICES)):
        raise ValueError('Invalid previous image record')
    return record, path.exists()


def write_previous(root, record, fence, sync_dir):
    write_atomic(Path(root) / PREVIOUS, json.dumps(record, sort_keys=True), fence, sync_dir)


def check_kept(kept, retire):
    # Every kept tag must still pin exactly its image, and no tag may be both kept and
    # retired. Checked before anything is committed or removed.
    if {entry['tag'] for entry in kept.values()} & {entry['tag'] for entry in retire}:
        raise RuntimeError('A rollback tag is both kept and retired; refusing to settle')
    for entry in kept.values():
        if image_id(entry['tag']) != entry['imageId']:
            raise RuntimeError(f"Kept rollback tag {entry['tag']} is missing or has drifted; refusing to settle")


def retire_old_tags(root, fence=lambda: None, sync_dir=fsync_dir):
    # Remove the retired rollback tags recorded in PREVIOUS. A tag that is gone is done;
    # one that now points elsewhere, or a Docker error, stays recorded for the next run.
    record, _ = load_previous(root)
    retire = record.get('retireTags', [])
    check_kept(record.get('keptTags', {}), retire)
    remaining = []
    for entry in retire:
        try:
            fence()
            remove_owned_tag(entry['tag'], entry['imageId'])
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            log(f"[rollback] ERROR: could not retire {entry['tag']} ({error}); kept for the next run")
            remaining.append(entry)
    if remaining != retire:
        write_previous(root, dict(record, retireTags=remaining), fence, sync_dir)
    if remaining:
        raise RuntimeError('Old rollback tags not removed yet; they stay recorded for the next cleanup')


def settle_verified(root, backup, rollout_id, fence=lambda: None, sync_dir=fsync_dir):
    # Runs only after both verified records are written (CI cleanup_verified and deploy.sh).
    # The rollout's own rollback tag of a replaced image becomes that service's kept
    # previous stable image and the older kept tag is retired; the tag of an image the
    # release reused is retired. PREVIOUS is committed first (every tag still exists),
    # then the retired tags are removed. Idempotent.
    previous = load_snapshot(backup, rollout_id)
    legacy = is_legacy(previous)
    record, known = load_previous(root)
    kept, retire = dict(record.get('keptTags', {})), list(record.get('retireTags', []))
    updated = {}
    for service, prefix in SERVICES:
        image = previous[prefix + 'ImageId']
        changed = bool(image) and image != container_image(service)
        # A config-only release reuses the live image: keep the older distinct one.
        updated[prefix + 'ImageId'] = image if changed or not known else record.get(prefix + 'ImageId', '')
        if legacy or not image:
            continue
        entry = {'tag': previous[prefix + 'RollbackTag'], 'imageId': image}
        if changed:
            old = kept.get(prefix)
            if old and old != entry and old not in retire:
                retire.append(old)
            kept[prefix] = entry
        elif kept.get(prefix) != entry and entry not in retire:
            retire.append(entry)
    # Before committing anything; otherwise PREVIOUS, the kept images and the snapshot
    # stay as they are.
    check_kept(kept, retire)
    write_previous(root, dict(updated, keptTags=kept, retireTags=retire), fence, sync_dir)
    retire_old_tags(root, fence, sync_dir)


def valid_state(text):
    # A deployment record worth restoring: a JSON object naming a commit.
    try:
        state = json.loads(text)
    except ValueError:
        return False
    return isinstance(state, dict) and isinstance(state.get('gitSha'), str) and bool(state['gitSha'])


def restore_pending(root, rollout_id):
    # Only after successful service recovery and while holding the matching deploy lock.
    state = root / '.last-deployed-commit.json'
    cur = json.loads(state.read_text(encoding='utf-8'))
    if not rollout_id or cur.get('rolloutId') != rollout_id or cur.get('deployState') != 'pending':
        raise RuntimeError('Refusing to restore another rollout')
    # The verified record may already have been written when the second write failed:
    # put it back first, so a rerun still finds this rollout pending.
    backup = root / (ROLLBACK_BACKUP + rollout_id)
    snapshot = backup / 'prev-images.json'
    if snapshot.is_file() and not is_legacy(json.loads(snapshot.read_text(encoding='utf-8'))):
        # Snapshots written before this record existed (legacy) have nothing to restore.
        saved = backup / VERIFIED_BACKUP
        data = json.loads(saved.read_text(encoding='utf-8')) if saved.is_file() else None
        if (not isinstance(data, dict) or set(data) != {'existed', 'content'} or not isinstance(data['existed'], bool)
                or not isinstance(data['content'], str if data['existed'] else type(None))
                or (data['existed'] and not valid_state(data['content']))):
            raise RuntimeError('Missing or invalid verified-record backup in the rollback snapshot; '
                               'refusing to restore the deployment state')
        if data['existed']:
            write_atomic(root / VERIFIED, data['content'])
        else:
            (root / VERIFIED).unlink(missing_ok=True)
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
const [pets, provider, immich] = process.argv.slice(1);
const port = Number(env.PORT || 3100);
const origin = `http://127.0.0.1:${port}`;
const get = url => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2500) });
async function readBounded(response, limit) {
  const chunks = [];
  for await (const chunk of response.body) {
    limit -= chunk.byteLength;
    if (limit < 0) throw Error();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function frontendReady() {
  const page = await get(origin + '/');
  if (page.status !== 200 || !/^text\/html\b/i.test(page.headers.get('content-type'))) return false;
  const html = await readBounded(page, 256 * 1024);
  const assets = new Set();
  // Only fetch local versioned shell assets, never external branding URLs or BOOT data.
  for (const [, ref] of html.matchAll(/<(?:script|link|img)\b[^>]*?\s(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
    if (!ref.startsWith('/assets/family/') && !ref.startsWith('/manifest.webmanifest?')) continue;
    const url = new URL(ref, origin);
    if (url.origin !== origin || (!url.pathname.startsWith('/assets/family/') && url.pathname !== '/manifest.webmanifest')) return false;
    if (!url.searchParams.has('v')) continue;
    if (!/^[a-f0-9]{10}$/i.test(url.searchParams.get('v'))) return false;
    assets.add(url.href);
  }
  const paths = new Set([...assets].map(url => new URL(url).pathname));
  if (!paths.has('/assets/family/app.js') || !paths.has('/assets/family/styles.css') || assets.size > 32) return false;
  const results = await Promise.all([...assets].map(async url => {
    const asset = await get(url);
    if (asset.status !== 200 || /^text\/html\b/i.test(asset.headers.get('content-type'))) return false;
    // Drain the response to catch interrupted transfers without buffering bundles.
    let bytes = 0;
    for await (const chunk of asset.body) bytes += chunk.byteLength;
    return bytes > 0;
  }));
  return results.every(Boolean);
}

async function immichReady() {
  // Match server.js, including deployments with a path prefix. No API key or cookies.
  const base = (env.IMMICH_INTERNAL_URL || 'http://immich-server:2283').trim().replace(/\/+$/, '');
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return false;
  const result = await get(base + '/api/server/ping');
  if (result.status !== 200) return false;
  const body = (await readBounded(result, 4096)).trim();
  return body === 'pong' || JSON.parse(body)?.res === 'pong';
}

async function check() {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`${origin}/api/family/health`,
        { redirect: 'error', signal: AbortSignal.timeout(1500) });
      const body = await res.json();
      if (res.status === 200 && body.ok === true && body.service === 'family-hub') break;
    } catch {}
    if (attempt >= 9) return 10;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const enabled = (env.ENABLE_IMMICH || '').trim().toLowerCase() === 'true';
  if (enabled !== (immich === 'on') || (!enabled && (pets === 'on' || provider !== 'off'))) return 14;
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
      const { config } = vision.loadConfig(stored, env);
      if (config.provider === 'off' || !Number.isFinite(config.monthlyBudgetUsd)) return 12;
      // Never instantiate the picker (DDL, timers, queue or paid requests).
      try {
        db.prepare('SELECT best_id, reason FROM vision_picks WHERE cache_key=?').get('readiness');
        const month = new Date().toISOString().slice(0, 7);
        const row = db.prepare('SELECT nanos FROM vision_month WHERE month=?').get(month);
        if (row && (!Number.isSafeInteger(row.nanos) || row.nanos < 0)) return 17;
      } catch { return 17; }
    } finally { db.close(); }
  }
  if (!await frontendReady().catch(() => false)) return 15;
  if (enabled && !await immichReady().catch(() => false)) return 16;
  return 0;
}
// Let fetch close its handles normally. An unresolved or rejected check fails closed.
process.exitCode = 13;
check().then(code => { process.exitCode = code; }, () => {});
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
    immich = env.get('ENABLE_IMMICH', '').strip().lower()
    if immich not in ('true', 'false'):
        raise ValueError('Missing or invalid Immich flag')
    if (enabled or provider != 'off') and immich != 'true':
        raise ValueError('Photo runtime requires Immich')
    if enabled:
        mounts = [v for v in hub['volumes'] if v['target'] == '/models']
        if (not hub.get('image', '').endswith('-family-hub-pet:local') or len(mounts) != 1
                or mounts[0].get('source') != str(root / '.pet-models') or mounts[0].get('read_only') is not True):
            raise ValueError('Invalid managed pet overlay')
    return 'on' if enabled else 'off', provider, 'on' if immich == 'true' else 'off'


# Leave room for rollback even after builds. Gate 6 is strictly observational.
DANGER_FREE_PERCENT = 10
DANGER_FREE_BYTES = 1024 ** 3


def verify_disk():
    total, _, free = shutil.disk_usage('/')
    if total <= 0:
        raise RuntimeError('Unknown root disk capacity')
    print(f'[disk] Root available: {100 * free / total:.1f}% ({free / 1024 ** 3:.2f} GiB)', flush=True)
    if free < DANGER_FREE_BYTES or free * 100 < total * DANGER_FREE_PERCENT:
        raise RuntimeError('Unsafe root disk space; refusing promotion')


def verify(root):
    verify_disk()
    settings = runtime_settings(root)
    result = subprocess.run(DOCKER + ['exec', 'home-family-hub', 'node', '-e', LIVE_CHECK, *settings],
                            cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=35)
    if result.returncode:
        reason = {10: 'health', 11: 'pet readiness', 12: 'Vision configuration', 14: 'Immich flag mismatch',
                  15: 'frontend assets', 16: 'Immich connectivity', 17: 'Vision tables or budget'}.get(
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
        return snapshot_images(root, Path(args[0]), *args[1:2])
    if action == 'restore-services':
        return restore_services(root, Path(args[0]))
    if action == 'cleanup-rollback-tags':
        return cleanup_rollback_tags(Path(args[0]), *args[1:2])
    if action == 'settle-verified':
        return settle_verified(root, Path(args[0]), args[1])
    if action == 'retire-old-tags':
        return retire_old_tags(root)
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
