"""生成不含原路径、无外部资源的本机复核页。"""
import base64
import hashlib
import io
import json
from pathlib import Path

from features import digest, image


PAGE_SIZE = 72


def thumbnail(row):
    source = row['source']
    if digest(source) != row['key']:
        raise ValueError('候选文件已变化，请重新运行复核')
    im = image(source)
    im.thumbnail((420, 420))
    buf = io.BytesIO()
    im.save(buf, 'JPEG', quality=87, exif=b'')
    return base64.b64encode(buf.getvalue()).decode('ascii')


def write_pages(out, rows, output, labels):
    if any(not s.strip() or s != s.strip() or s.startswith(('=', '+', '-', '@')) or
           any(ord(c) < 32 for c in s) for s in labels):
        raise ValueError('相册名含不适合导出到表格的前缀、空格或控制字符')
    pending = [(r, v) for r, v in zip(rows, output, strict=True) if v['role'] == 'candidate']
    pending.sort(key=lambda pair: pair[1]['choices'][-1] is None)
    template = Path(__file__).with_name('review.html').read_text(encoding='utf-8')
    pages = []
    total = (len(pending) + PAGE_SIZE - 1) // PAGE_SIZE
    for start in range(0, len(pending), PAGE_SIZE):
        items = [dict(key=r['key'], date=r['date'], suggestion=v['choices'][-1],
                      reason=v['reason'], photo=thumbnail(r))
                 for r, v in pending[start:start + PAGE_SIZE]]
        payload = json.dumps(dict(labels=labels, items=items, start=start, page=len(pages) + 1,
                                  total=total), ensure_ascii=False).replace('<', '\\u003c')
        html = template.replace('/*DATA*/null', payload)
        signature = hashlib.sha256(html.encode()).hexdigest()[:12]
        filename = f'复核-{len(pages)+1:03d}-{signature}.html'
        (out / filename).write_text(html, encoding='utf-8')
        pages.append(filename)
    return pages
