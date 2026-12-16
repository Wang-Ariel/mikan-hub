"""离线提取猫咪特征。缓存仅包含数值数组，不反序列化可执行对象。"""
import hashlib
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import BadZipFile

import numpy as np
from PIL import Image, ImageOps


SCHEMA = 'cat-v1-640-224-pad-006'
MODELS = ('yolov10n/onnx/model.onnx', 'dinov2-small/onnx/model.onnx')


def digest(path):
    with path.open('rb') as src:
        return hashlib.file_digest(src, 'sha256').hexdigest()


def cache_write(target, write):
    """不可写时跳过缓存，不留下半份索引、向量或判定。"""
    tmp = None
    try:
        with NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
            write(tmp)
        os.replace(tmp.name, target)
    except OSError:
        if tmp is not None:
            try:
                Path(tmp.name).unlink(missing_ok=True)
            except OSError:
                pass


def image(path):
    with Image.open(path) as im:
        return ImageOps.exif_transpose(im).convert('RGB')


def dhash(im):
    gray = np.asarray(im.convert('L').resize((9, 8), Image.Resampling.LANCZOS))
    return int.from_bytes(np.packbits(gray[:, 1:] > gray[:, :-1]).tobytes(), 'big')


def cat_crop(im, boxes):
    """输入 YOLOv10 端到端输出。多只猫和疑似屏幕中的猫不作单体标签。"""
    if boxes.ndim != 2 or boxes.shape[1] != 6 or not np.isfinite(boxes).all():
        raise ValueError('检测器输出格式错误：预期 N×6')
    cats = sorted((b for b in boxes if b[5] == 15 and b[4] >= .05), key=lambda b: -b[4])
    if not cats:
        return im, 0., False, False
    x1, y1, x2, y2, confidence, _ = cats[0]
    cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
    screen = any(cls in (62, 63) and p >= .30 and a < cx < c and b < cy < d
                 for a, b, c, d, p, cls in boxes)
    multiple = any(b[4] >= .25 for b in cats[1:])
    w, h = im.size
    ratio = 640 / max(w, h)
    dx, dy = (640 - round(w * ratio)) // 2, (640 - round(h * ratio)) // 2
    m = .06 * max(x2 - x1, y2 - y1)
    rect = (max(0, int((x1 - dx - m) / ratio)), max(0, int((y1 - dy - m) / ratio)),
            min(w, int((x2 - dx + m) / ratio)), min(h, int((y2 - dy + m) / ratio)))
    if rect[2] - rect[0] < 12 or rect[3] - rect[1] < 12:
        return im, 0., screen, multiple
    return im.crop(rect), float(confidence), screen, multiple


class Encoder:
    def __init__(self, models, cache):
        self.paths = [models / x for x in MODELS]
        self.cache = cache / SCHEMA / ('-'.join(digest(x) for x in self.paths))
        self.shared_cache = cache / 'shared-refs' / SCHEMA / self.cache.name
        try:
            self.cache.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass  # 可完全不落盘运行。
        self.sessions = None
        self.hits = self.misses = 0

    def extract(self, im):
        if self.sessions is None:
            import onnxruntime as ort
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 1
            opts.inter_op_num_threads = 1
            self.sessions = [ort.InferenceSession(str(p), sess_options=opts,
                             providers=['CPUExecutionProvider']) for p in self.paths]
        detector, dino = self.sessions
        frame = ImageOps.pad(im, (640, 640), color=(114, 114, 114))
        tensor = np.asarray(frame, dtype='f').transpose(2, 0, 1)[None] / 255
        boxes = detector.run(None, {'images': tensor})[0][0]
        crop, prob, screen, multiple = cat_crop(im, boxes)
        batch = np.stack([np.asarray(ImageOps.fit(x, (224, 224)), dtype='f') for x in (im, crop)])
        pixels = (batch / 255 - np.array([.485, .456, .406], dtype='f')) / np.array([.229, .224, .225], dtype='f')
        z = dino.run(['last_hidden_state'], {'pixel_values': pixels.transpose(0, 3, 1, 2).copy()})[0][:, 0, :]
        norms = np.linalg.norm(z, axis=1, keepdims=True)
        if z.shape != (2, 384) or not np.isfinite(z).all() or np.min(norms) < 1e-6:
            raise ValueError('无效的 DINOv2 特征')
        return dict(features=z / norms, prob=prob, screen=screen, multiple=multiple,
                    fingerprint=np.uint64(dhash(im)))

    def get(self, path, key, *, decoded=None, cache=None):
        target = (cache or self.cache) / (key + '.npz')
        try:
            with np.load(target, allow_pickle=False) as data:
                rec = {k: data[k] for k in ('features', 'prob', 'screen', 'multiple', 'fingerprint')}
                if (rec['features'].shape == (2, 384) and np.isfinite(rec['features']).all()
                        and all(rec[k].shape == () for k in ('prob', 'screen', 'multiple', 'fingerprint'))
                        and np.isfinite(rec['prob'])):
                    self.hits += 1
                    return rec
        except (OSError, KeyError, ValueError, EOFError, TypeError, BadZipFile):
            pass
        if decoded is None and path is None:
            return None  # 索引命中但文件缺失或损坏，向 Hub 重取缩略图。
        rec = self.extract(decoded if decoded is not None else image(path))
        cache_write(target, lambda tmp: np.savez(tmp, **rec))
        self.misses += 1
        return rec
