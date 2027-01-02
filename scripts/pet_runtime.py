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
# at rollback time. Every protected image is pinned by a per-rollout, per-service
# temporary tag, removed only once the whole rollback or promotion has finished.
# A verified promotion moves the replaced image to a rotating per-service
# prev-stable tag, which keeps the previous stable image resolvable. It lives in one
# fixed repository, whatever variant (plain or pet image) a service currently uses.
ROLLBACK_PREFIX = 'rollback-'
STABLE_REPO = 'mikan-hub-deploy-managed'
ROLLBACK_BACKUP = '.deploy-rollback-'
# Shared by CI (deploy_storage.cleanup_verified) and deploy.sh: the last distinct stable
# image ID per service, plus the managed prev-stable tag and the image it must point to.
PREVIOUS = '.deploy-previous-images.json'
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


def rollout_of(backup, rollout_id=None):
    name = Path(backup).name
    derived = name[len(ROLLBACK_BACKUP):] if name.startswith(ROLLBACK_BACKUP) else ''
    if rollout_id and derived and rollout_id != derived:
        raise ValueError('Rollout id does not match the rollback snapshot directory')
    return rollout_id or derived


def sibling_ref(image_tag, tag):
    # Same repository as the production image (registry ports kept), another tag.
    repo = image_tag.split('@', 1)[0]
    head, sep, tail = repo.rpartition(':')
    if sep and '/' not in tail:
        repo = head
    if not repo or any(c.isspace() for c in repo):
        raise ValueError('Cannot derive a tag from the running image reference')
    return repo + ':' + tag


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
            rollback = sibling_ref(tag, rollback_suffix(prefix, rid))
            plan.append((service, image, rollback))
        images.update({prefix + 'ImageId': image, prefix + 'ImageTag': tag, prefix + 'RollbackTag': rollback})
    if requires_snapshot(root) and not all(images[p + k] for _, p in SERVICES for k in ('ImageId', 'ImageTag')):
        raise RuntimeError('Cannot capture all rollback images')
    # Check every target before the first write: never overwrite an existing tag, a
    # production tag, or the other service's pin (both services may share a repository).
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
                    ref != sibling_ref(tag, rollback_suffix(prefix, rid)) or ref in production)):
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
    # Idempotent: tags already gone are fine; a moved tag is reported, never removed.
    remove_rollback_tags(load_snapshot(backup, rollout_id))


def fsync_dir(path):
    if hasattr(os, 'O_DIRECTORY'):  # the deployment hosts are Linux
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def stable_ref(prefix):
    return f'{STABLE_REPO}:prev-stable-{prefix}'


def hold_ref(prefix, rollout_id):
    # Keeps the replaced managed image alive (containerd) until the new record is committed,
    # so an abandoned settlement can still put the slot back.
    return f'{STABLE_REPO}:held-' + rollback_suffix(prefix, rollout_id)[len(ROLLBACK_PREFIX):]


def load_previous(root):
    # Missing or pre-slot records simply have no managed stable tags yet.
    path = Path(root) / PREVIOUS
    if path.is_symlink():
        raise ValueError('Invalid previous image record')
    record = json.loads(path.read_bytes()) if path.exists() else {}
    for _, prefix in SERVICES:
        image, tag, stable = (record.get(prefix + k, '') for k in ('ImageId', 'StableTag', 'StableImageId'))
        if (not all(isinstance(v, str) for v in (image, tag, stable)) or (image and not IMAGE_ID.fullmatch(image))
                or bool(tag) != bool(stable) or (stable and not IMAGE_ID.fullmatch(stable))
                or tag not in ('', stable_ref(prefix))):
            raise ValueError('Invalid previous image record')
    pending = record.get('pendingSettlement')
    if pending is not None:
        targets = pending.get('targets') if isinstance(pending, dict) else None
        held = pending.get('held', {}) if isinstance(pending, dict) else None
        if (not isinstance(pending.get('rolloutId'), str) or not pending['rolloutId']
                or not isinstance(targets, dict) or not isinstance(held, dict)
                or not set(targets) <= {stable_ref(prefix) for _, prefix in SERVICES} or not set(held) <= set(targets)
                or not all(isinstance(v, str) and IMAGE_ID.fullmatch(v) for v in (*targets.values(), *held.values()))):
            raise ValueError('Invalid pending settlement record')
    return record, path.exists()


def write_previous(root, record, fence, sync_dir):
    root = Path(root)
    fence()
    with tempfile.TemporaryDirectory(dir=root) as stage:
        tmp = Path(stage) / 'images.json'
        with tmp.open('x', encoding='utf-8') as f:
            tmp.chmod(0o600)
            json.dump(record, f, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        fence()
        os.replace(tmp, root / PREVIOUS)
        sync_dir(root)


def pin_prev_stable(root, backup, rollout_id, fence=lambda: None, sync_dir=fsync_dir):
    # First step of promoting a verified rollout (CI and deploy.sh), while it is still
    # pending: keep the last distinct stable image per service, recorded in PREVIOUS and,
    # for rollouts with rollback tags, pinned by the managed prev-stable tag (its only
    # lasting reference on containerd). The rollback tags stay until both verified records
    # are written (cleanup_rollback_tags), so a pending rollout can always roll back.
    # Order: check every service; persist the intent (pendingSettlement); hold each
    # replaced managed image; write and verify the stable tags; commit the record; drop
    # the holds. A rerun resumes exactly the recorded intent of this rollout, and a
    # rollback of this rollout undoes it (abandon_settlement).
    previous = load_snapshot(backup, rollout_id)
    rid = previous.get('rolloutId', rollout_id)
    legacy = is_legacy(previous)
    older, known = load_previous(root)
    pending = older.get('pendingSettlement')
    if pending and pending['rolloutId'] != rid:
        raise RuntimeError(f"Settlement of rollout {pending['rolloutId']} is unfinished; refusing to settle another")
    intended = pending['targets'] if pending else {}
    held = dict(pending.get('held', {})) if pending else {}
    record, pins = {}, []
    for service, prefix in SERVICES:
        image = previous[prefix + 'ImageId']
        live = container_image(service) if image else ''
        rotate = bool(image) and image != live
        # A config-only release reuses the live image: keep the older distinct one.
        record[prefix + 'ImageId'] = image if rotate or not known else older.get(prefix + 'ImageId', '')
        managed, managed_id = older.get(prefix + 'StableTag', ''), older.get(prefix + 'StableImageId', '')
        if rotate and not legacy:
            stable = stable_ref(prefix)
            current = image_id(stable)
            # Only overwrite our own slot: recorded as managed and unchanged, or already
            # written by this rollout's recorded intent. Never claim an unknown tag.
            owned = (stable == managed and current == managed_id) or (intended.get(stable) == image == current)
            if current and not owned:
                raise RuntimeError(f'Stable tag {stable} is not managed by this deployment or has drifted; '
                                   'refusing to overwrite it')
            if current != image and image_id(previous[prefix + 'RollbackTag']) != image:
                raise RuntimeError(f'Rollback tag for {service} is missing or moved; cannot keep the previous '
                                   'stable image')
            hold = hold_ref(prefix, rid)
            hold_id = image_id(hold)
            if hold_id and held.get(stable) != hold_id:
                raise RuntimeError(f'Hold tag {hold} is not managed by this deployment; refusing to settle')
            if stable == managed and current == managed_id and managed_id != image:
                held[stable] = managed_id
            pins.append((service, prefix, previous[prefix + 'RollbackTag'], stable, image, current))
            managed, managed_id = stable, image
        elif managed and image_id(managed) != managed_id:
            raise RuntimeError(f'Managed stable tag {managed} is missing or has drifted; refusing to settle')
        record[prefix + 'StableTag'], record[prefix + 'StableImageId'] = managed, managed_id
    if pending or any(current != image for *_, image, current in pins):
        targets = {stable: image for _, _, _, stable, image, _ in pins}
        intent = dict(rolloutId=rid, targets=targets, held=held)
        write_previous(root, dict(older, pendingSettlement=intent), fence, sync_dir)
    for service, prefix, ref, stable, image, current in pins:
        if current != image:
            if stable in held and image_id(hold_ref(prefix, rid)) != held[stable]:
                fence()
                subprocess.run(DOCKER + ['tag', stable, hold_ref(prefix, rid)], stdin=subprocess.DEVNULL, check=True)
            fence()
            subprocess.run(DOCKER + ['tag', ref, stable], stdin=subprocess.DEVNULL, check=True)
        if image_id(stable) != image:
            raise RuntimeError(f'Stable tag {stable} does not resolve to the previous {service} image')
        log(f'[rollback] Previous stable {service} image kept as {stable}')
    write_previous(root, record, fence, sync_dir)  # final record, without pendingSettlement
    release_holds(held, rid, fence)
    if legacy:
        log('[rollback] Legacy snapshot without rollback tags; previous images were not pinned')


def release_holds(held, rid, fence):
    for _, prefix in SERVICES:
        if stable_ref(prefix) in held:
            fence()
            remove_owned_tag(hold_ref(prefix, rid), held[stable_ref(prefix)])


def abandon_settlement(root, rollout_id, fence=lambda: None, sync_dir=fsync_dir):
    # Rolling back a rollout whose prev-stable pinning stopped half way: put every slot it
    # touched back to the recorded managed image (or remove a slot it created), then drop
    # the intent. Raises, keeping the snapshot, if a slot cannot be put back.
    older, _ = load_previous(root)
    pending = older.get('pendingSettlement')
    if not pending or pending['rolloutId'] != rollout_id:
        return
    held = pending.get('held', {})
    for _, prefix in SERVICES:
        stable = stable_ref(prefix)
        if stable not in pending['targets']:
            continue
        original = older.get(prefix + 'StableImageId', '') if older.get(prefix + 'StableTag') == stable else ''
        current = image_id(stable)
        if original:
            if current != original:
                hold = hold_ref(prefix, rollout_id)
                source = hold if image_id(hold) == original else original
                if image_id(source) != original:
                    raise RuntimeError(f'Cannot put {stable} back: the previous managed image is gone; '
                                       'rollback snapshot kept')
                fence()
                subprocess.run(DOCKER + ['tag', source, stable], stdin=subprocess.DEVNULL, check=True)
                if image_id(stable) != original:
                    raise RuntimeError(f'{stable} does not resolve to the previous managed image after the rollback')
        elif current:
            fence()
            remove_owned_tag(stable, pending['targets'][stable])  # a slot this rollout created
    record = {k: v for k, v in older.items() if k != 'pendingSettlement'}
    write_previous(root, record, fence, sync_dir)
    release_holds(held, rollout_id, fence)
    log(f'[rollback] Unfinished prev-stable settlement of {rollout_id} undone')


def finish_rollback(root, backup, rollout_id=None):
    # Last step of a rollback, after services, Caddy and deployment state are restored.
    previous = load_snapshot(backup, rollout_id)
    abandon_settlement(root, previous.get('rolloutId', rollout_id))
    remove_rollback_tags(previous)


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
    if action == 'pin-prev-stable':
        return pin_prev_stable(root, Path(args[0]), args[1])
    if action == 'finish-rollback':
        return finish_rollback(root, Path(args[0]), *args[1:2])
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
