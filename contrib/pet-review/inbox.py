"""从指定的本地候选目录只读收集图片；不跟随符号链接。"""
from collections import Counter
from datetime import date
import re

from PIL import Image

from features import digest


SUPPORTED = {'.jpg', '.jpeg', '.png', '.webp'}


def capture_date(path, im):
    exif = im.getexif()
    value = exif.get_ifd(0x8769).get(36867) or exif.get(36867) or exif.get(306)
    for source in (str(value or ''), path.name):
        m = re.match(r'^(\d{4})[-:](\d\d)[-:](\d\d)', source)
        if m:
            try:
                return date(*map(int, m.groups())).isoformat()
            except ValueError:
                pass
    return ''


def collect(rows, root, folder):
    root = root.resolve()
    inbox = (root / folder).resolve()
    if not inbox.is_dir() or not inbox.is_relative_to(root) or inbox == root:
        raise ValueError('请指定清单目录下独立的待选子目录')
    if any(r['source'].is_relative_to(inbox) and r['role'] != 'candidate' for r in rows):
        raise ValueError('待选目录不能包含训练或测试图片')
    seen = {row['key'] for row in rows}
    new_rows = {}
    stats = Counter()
    failures = []
    for path in sorted(inbox.rglob('*')):
        if not path.is_file() or path.suffix.lower() not in SUPPORTED:
            continue
        if path.is_symlink() or not path.resolve().is_relative_to(inbox):
            stats['skipped_links'] += 1
            continue
        relative = path.relative_to(root).as_posix()
        try:
            key = digest(path)
            if key in seen:
                stats['duplicates'] += 1
                previous = new_rows.get(key)
                if previous and not previous['date']:
                    with Image.open(path) as im:
                        day = capture_date(path, im)
                    if day:
                        previous.update(path=relative, source=path, date=day)
                        stats['undated'] -= 1
                continue
            with Image.open(path) as im:
                if im.format not in ('JPEG', 'PNG', 'WEBP') or getattr(im, 'is_animated', False):
                    stats['unsupported'] += 1
                    continue
                day = capture_date(path, im)
                im.load()
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
            failures.append(relative)
            continue
        seen.add(key)
        new_rows[key] = dict(path=relative, source=path, key=key, date=day, label='', role='candidate')
        rows.append(new_rows[key])
        stats['added'] += 1
        if not day:
            stats['undated'] += 1
    return {**stats, 'unreadable': failures}
