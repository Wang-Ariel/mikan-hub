"""Orange Hub 本机模型进程。通过标准输入/输出逐张索取缩略图，不持有云相册密钥。"""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import sys

import numpy as np
from PIL import Image, ImageOps

from features import Encoder
from recognition import folds, make_groups, near_duplicate, predict, reject_unfamiliar, support_threshold


def send(**fields):
    print(json.dumps(fields, allow_nan=False), flush=True)


def receive_image():
    send(need=True)
    raw = base64.b64decode(json.loads(input())['bytes'], validate=True)
    with Image.open(io.BytesIO(raw)) as im:
        if im.width * im.height > 16000000:
            raise ValueError('thumbnail')
        rgb = ImageOps.exif_transpose(im).convert('RGB')
        scale = 208 / max(rgb.size)
        return rgb.resize(tuple(max(1, round(d * scale)) for d in rgb.size), Image.Resampling.LANCZOS)


def extract(encoder, row):
    # 先按资产版本查找内容摘要；缺少版本时重读缩略图，不盲信旧缓存。
    key = hashlib.sha256(json.dumps([row['id'], row['stamp']]).encode()).hexdigest()
    index = encoder.cache / ('asset-v1-' + key)
    if row['stamp'] and index.is_file():
        digest = index.read_text('ascii').strip()
        if len(digest) == 64 and all(c in '0123456789abcdef' for c in digest):
            if (encoder.cache / (digest + '.npz')).is_file():
                return encoder.get(None, digest)
    im = receive_image()
    digest = hashlib.sha256(str(im.size).encode() + im.tobytes()).hexdigest()
    result = encoder.get(None, digest, decoded=im)
    if row['stamp']:
        index.write_text(digest, encoding='ascii')
    return result


def classify(rows, features):
    labels = np.array([r['label'] for r in rows])
    known = np.flatnonzero((labels == 0) | (labels == 1))
    if len(known) < 15 or len(set(labels[known])) != 2:
        raise ValueError('training')
    negative = np.flatnonzero(labels == 2)
    undecided = np.flatnonzero(labels < 0)
    whole, crop = np.stack([r['features'] for r in features]).transpose(1, 0, 2)
    days = np.array([r['date'] for r in rows])
    probs = np.array([float(r['prob']) for r in features])
    blocked = np.array([bool(r['screen'] or r['multiple']) for r in features])
    hashes = np.array([r['fingerprint'] for r in features])
    groups = np.arange(len(rows))
    train = np.r_[known, negative]
    groups[train] = train[make_groups(days[train], hashes[train], whole[train])]
    y = np.where(labels == 2, -1, labels)
    data = y, groups, whole, crop, probs, blocked
    result = np.full(len(rows), -1, dtype=int)
    # 已入册的照片必须是折外预测，绝不能用自己的相册标签证明自己。
    for tr, te in folds(y, groups, known):
        tr = tr[days[tr] != '']
        pred, _ = predict(data, tr, te)
        neg = negative[~np.isin(groups[negative], groups[te])]
        pred[reject_unfamiliar(data, tr, neg, te, pred[:, -1]), -1] = -1
        result[te] = pred[:, -1]
    if len(undecided):
        tr = known[days[known] != '']
        pred, _ = predict(data, tr, undecided)
        pred[reject_unfamiliar(data, tr, negative, undecided, pred[:, -1]), -1] = -1
        result[undecided] = pred[:, -1]
    for i, row in enumerate(rows):
        if row['confirmed'] and labels[i] in (0, 1):
            result[i] = labels[i]
        if result[i] < 0 or labels[i] >= 0 or row.get('both'):
            continue
        # 只对真正未入册的照片去近重复；不要隐藏同一张照片在两册的纠错建议。
        same = known[y[known] == result[i]]
        scores = whole[same] @ whole[i]
        if any(near_duplicate(scores[j], hashes[i], hashes[same[j]]) for j in np.flatnonzero(scores >= .90)):
            result[i] = -1
    return [[rows[i]['id'], int(value)] for i, value in enumerate(result) if value >= 0]


def classify_single(rows, features):
    """家庭共享只开放一本宠物相册时的单目标识别：只用这一本相册作参考，不需要也不读取另一本。

    每个视角按拍摄组求中心，用训练组留一法校准支持阈值；候选必须在整图和裁剪两个视角都
    达到阈值、可靠检出单只猫才建议加入。没有对比相册，阈值偏严；明确的「都不是」用于二次过滤。
    """
    labels = np.array([r['label'] for r in rows])
    known = np.flatnonzero(labels == 0)
    negative = np.flatnonzero(labels == 2)
    undecided = np.flatnonzero(labels < 0)
    if len(known) < 15:
        raise ValueError('training')
    whole, crop = np.stack([r['features'] for r in features]).transpose(1, 0, 2)
    days = np.array([r['date'] for r in rows])
    probs = np.array([float(r['prob']) for r in features])
    blocked = np.array([bool(r['screen'] or r['multiple']) for r in features])
    hashes = np.array([r['fingerprint'] for r in features])
    groups = np.arange(len(rows))
    groups[known] = known[make_groups(days[known], hashes[known], whole[known])]
    good = known[~blocked[known] & (probs[known] >= .25) & (days[known] != '')]
    if len(set(groups[good])) < 6:
        raise ValueError('training')
    query = undecided[~blocked[undecided] & (probs[undecided] >= .25)]
    result = np.full(len(rows), -1, dtype=int)
    if not len(query):
        return []
    accept = np.ones(len(query), dtype=bool)
    for vectors in (whole, crop):
        centers = []
        for g in np.unique(groups[good]):
            avg = vectors[good[groups[good] == g]].mean(axis=0)
            centers.append(avg / max(np.linalg.norm(avg), 1e-8))
        centers = np.stack(centers)
        threshold = support_threshold(centers)
        for start in range(0, len(query), 256):
            part = slice(start, start + 256)
            near = np.sort(vectors[query[part]] @ centers.T, axis=1)[:, -3:].mean(axis=1)
            accept[part] &= near >= threshold
    result[query[accept]] = 0
    y = np.where(labels == 2, -1, np.where(labels == 0, 0, -1))
    data = y, groups, whole, crop, probs, blocked
    rejected = reject_unfamiliar(data, good, negative, undecided, result[undecided])
    result[undecided[rejected]] = -1
    for i in np.flatnonzero(result >= 0):
        # 与相册中已有照片近重复的不再重复建议。
        scores = whole[known] @ whole[i]
        if any(near_duplicate(scores[j], hashes[i], hashes[known[j]]) for j in np.flatnonzero(scores >= .90)):
            result[i] = -1
    return [[rows[i]['id'], 0] for i in np.flatnonzero(result >= 0)]


def main():
    if hasattr(os, 'nice') and os.nice(0) < 10:
        os.nice(10 - os.nice(0))
    os.umask(0o077)
    models, cache = map(Path, sys.argv[1:])
    encoder = Encoder(models, cache)
    rows, features = [], []
    for line in sys.stdin:
        row = json.loads(line)
        if row.get('finish'):
            try:
                send(matches=(classify_single if row.get('single') else classify)(rows, features))
            except ValueError:
                send(error='training')
            return
        features.append(extract(encoder, row))
        rows.append(row)
        send(ok=True)


if __name__ == '__main__':
    main()
