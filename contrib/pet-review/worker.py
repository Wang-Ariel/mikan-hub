"""Orange Hub 本机模型进程。通过标准输入/输出逐张索取缩略图，不持有云相册密钥。"""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sys

import numpy as np
from PIL import Image, ImageOps

from features import Encoder, cache_write
from recognition import co_occurrence, folds, make_groups, near_duplicate, predict, reject_unfamiliar, support_threshold


# 行标签：-1 未定，-2 明确「都不是」，0..N-1 为第几只宠物。
NEITHER = -2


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


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def asset_index(row):
    return 'asset-v1-' + fingerprint([row['id'], row['stamp']])


def prune_features(cache, live, known=()):
    """仅清理本隔离目录的资产索引和孤立向量。无票据、无判定基线也执行。"""
    try:
        names = set(os.listdir(cache))
        indices = {s for s in names if re.fullmatch(r'asset-v1-[0-9a-f]{64}', s)}
        vectors = {s for s in names if re.fullmatch(r'[0-9a-f]{64}\.npz', s)}
        for name in indices - live:
            (cache / name).unlink(missing_ok=True)
        # 无待回收向量时不打开逐张索引；真要删除时必须以全部存活索引为准。
        if not vectors or (indices <= live and vectors.issubset(known)):
            return
        for name in indices & live:
            digest = (cache / name).read_bytes().strip()
            if re.fullmatch(rb'[0-9a-f]{64}', digest):
                vectors.discard(digest.decode('ascii') + '.npz')
        for name in vectors:
            (cache / name).unlink(missing_ok=True)
    except OSError:
        # 读不到存活索引时不能断言其向量孤立，下次完整枚举再试。
        return


def extract(encoder, row, cache):
    # 先按资产版本查找内容摘要；缺少版本时重读缩略图，不盲信旧缓存。
    index = cache / asset_index(row)
    if row['stamp']:
        try:
            digest = index.read_text('ascii').strip()
            if len(digest) == 64 and all(c in '0123456789abcdef' for c in digest):
                cached = encoder.get(None, digest, cache=cache)
                if cached is not None:
                    return cached, digest
        except (OSError, UnicodeError):
            pass
    im = receive_image()
    digest = hashlib.sha256(str(im.size).encode() + im.tobytes()).hexdigest()
    result = encoder.get(None, digest, decoded=im, cache=cache)
    if row['stamp']:
        cache_write(index, lambda tmp: tmp.write(digest.encode('ascii')))
    return result, digest


def classify(rows, features, *, queries_only=False, classes=2):
    """两只及以上宠物：单宠照片给出唯一身份；多只同框的照片另行给出同框宠物集合。"""
    labels = np.array([r['label'] for r in rows])
    known = np.flatnonzero((labels >= 0) & (labels < classes))
    if classes < 2 or len(known) < 15 or len(set(labels[known])) != classes:
        raise ValueError('training')
    negative = np.flatnonzero(labels == NEITHER)
    undecided = np.flatnonzero(labels == -1)
    whole, crop = np.stack([r['features'] for r in features]).transpose(1, 0, 2)
    days = np.array([r['date'] for r in rows])
    probs = np.array([float(r['prob']) for r in features])
    blocked = np.array([bool(r['screen'] or r['multiple']) for r in features])
    screen = np.array([bool(r['screen']) for r in features])
    multiple = np.array([bool(r['multiple']) for r in features])
    hashes = np.array([r['fingerprint'] for r in features])
    groups = np.arange(len(rows))
    train = np.r_[known, negative]
    groups[train] = train[make_groups(days[train], hashes[train], whole[train])]
    y = np.where(labels < 0, -1, labels)
    data = y, groups, whole, crop, probs, blocked
    result = np.full(len(rows), -1, dtype=int)
    together = {}
    # 已入册的照片必须是折外预测，绝不能用自己的相册标签证明自己。
    for tr, te in (() if queries_only else folds(y, groups, known)):
        tr = tr[days[tr] != '']
        pred, _ = predict(data, tr, te, classes)
        neg = negative[~np.isin(groups[negative], groups[te])]
        pred[reject_unfamiliar(data, tr, neg, te, pred[:, -1]), -1] = -1
        result[te] = pred[:, -1]
        # 参考相册里的多猫照片同样折外判定同框，绝不按参考标签当作单只。
        crowd = te[multiple[te]]
        if len(crowd):
            for i, row in zip(crowd, co_occurrence(data, tr, crowd, classes, screen)):
                if row.any():
                    together[i] = [int(k) for k in np.flatnonzero(row)]
    if len(undecided):
        tr = known[days[known] != '']
        pred, _ = predict(data, tr, undecided, classes)
        pred[reject_unfamiliar(data, tr, negative, undecided, pred[:, -1]), -1] = -1
        result[undecided] = pred[:, -1]
        # 多只同框只看未定照片；单宠身份已拒绝多猫照片，二者互不覆盖。
        crowd = undecided[multiple[undecided]]
        if len(crowd):
            hits = co_occurrence(data, tr, crowd, classes, screen)
            for i, row in zip(crowd, hits):
                if row.any():
                    together[i] = [int(k) for k in np.flatnonzero(row)]
    for i, row in enumerate(rows):
        # 人工确认的身份永远优先，适用于任意一只已登记宠物。
        if row['confirmed'] and labels[i] >= 0:
            result[i] = labels[i]
        if result[i] < 0 or labels[i] >= 0 or row.get('both'):
            continue
        # 只对真正未入册的照片去近重复；不要隐藏同一张照片在两册的纠错建议。
        same = known[y[known] == result[i]]
        scores = whole[same] @ whole[i]
        if any(near_duplicate(scores[j], hashes[i], hashes[same[j]]) for j in np.flatnonzero(scores >= .90)):
            result[i] = -1
    out = [[rows[i]['id'], int(value)] for i, value in enumerate(result) if value >= 0]
    out += [[rows[i]['id'], members] for i, members in sorted(together.items()) if result[i] < 0]
    return out


def classify_single(rows, features):
    """家庭共享只开放一本宠物相册时的单目标识别：只用这一本相册作参考，不需要也不读取另一本。

    每个视角按拍摄组求中心，用训练组留一法校准支持阈值；候选必须在整图和裁剪两个视角都
    达到阈值、可靠检出单只猫才建议加入。没有对比相册，阈值偏严；明确的「都不是」用于二次过滤。
    """
    labels = np.array([r['label'] for r in rows])
    known = np.flatnonzero(labels == 0)
    negative = np.flatnonzero(labels == NEITHER)
    undecided = np.flatnonzero(labels == -1)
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
            centers.append(vectors[good[groups[good] == g]].mean(axis=0, dtype=np.float64))
        centers = np.stack(centers)
        centers /= np.maximum(np.linalg.norm(centers, axis=1, keepdims=True), 1e-8)
        threshold = support_threshold(centers)
        # 固定每行的归约路径；不能让单张增量和批量查询走不同的 BLAS 内核。
        for pos, i in enumerate(query):
            scores = np.einsum('ij,j->i', centers, vectors[i], dtype=np.float64, optimize=False)
            accept[pos] &= np.sort(scores)[-3:].mean() >= threshold
    result[query[accept]] = 0
    y = np.where(labels == 0, 0, -1)
    data = y, groups, whole, crop, probs, blocked
    rejected = reject_unfamiliar(data, good, negative, undecided, result[undecided])
    result[undecided[rejected]] = -1
    for i in np.flatnonzero(result >= 0):
        # 与相册中已有照片近重复的不再重复建议。
        scores = whole[known] @ whole[i]
        if any(near_duplicate(scores[j], hashes[i], hashes[known[j]]) for j in np.flatnonzero(scores >= .90)):
            result[i] = -1
    return [[rows[i]['id'], 0] for i in np.flatnonzero(result >= 0)]


class Scan:
    """模型摘要目录内的判定基线；负结果也缓存，不保存照片、明文 ID 或操作票据。"""
    def __init__(self, encoder, rows, config, single=False, full=False, family=False, classes=2):
        if single:
            classes = 1
        if not isinstance(classes, int) or isinstance(classes, bool) or not 1 <= classes <= 64:
            raise ValueError('classes')
        self.encoder, self.rows, self.single, self.classes = encoder, rows, single, classes
        # 同一模型会话，两套独立文件。共享判定与他人样本一起撤销，本人已入册的图仍走自有缓存。
        self.live = {encoder.cache: set()}
        if family:
            self.live[encoder.shared_cache] = set()
            try:
                encoder.shared_cache.mkdir(parents=True, exist_ok=True)
            except OSError:
                pass
        self.path = (encoder.shared_cache if family else encoder.cache) / 'decisions-v1.json'
        self.caches = [encoder.shared_cache if family and row.get('sharedRef') else encoder.cache for row in rows]
        self.keys = [fingerprint(row) for row in rows]
        # 「都不是」与参考样本一样决定训练范围：变化时必须完整重算，增量时也要带上。
        self.refs = [i for i, row in enumerate(rows) if row['label'] >= 0 or row['label'] == NEITHER]
        # 双册重叠项也影响参考范围，但不进入训练集。保留折外纠错的原始顺序。
        members = [key for key, row in zip(self.keys, rows) if row['label'] >= 0 or row['label'] == NEITHER or row['both']]
        self.scope = fingerprint([config, single, members] + ([] if classes in (1, 2) else [classes]))
        self.pruned = False
        self.decisions = {}
        self.features = {}
        self.digests = {}
        if not full and self.refs and all(rows[i]['stamp'] for i in self.refs):
            try:
                self.decisions = self.restore()
            except (OSError, ValueError, TypeError, KeyError, RecursionError):
                pass  # 基线不存在、不完整或损坏：回到完整比对。
        # Hub 在完整枚举并复核权限后才发送清单。先回收，样本被清空导致训练失败也不留旧向量。
        known = {cache: set() for cache in self.live}
        for row, key, cache in zip(rows, self.keys, self.caches):
            if row['stamp']:
                self.live[cache].add(asset_index(row))
            if key in self.decisions:
                known[cache].add(self.decisions[key][1] + '.npz')
        for cache, live in self.live.items():
            prune_features(cache, live, known[cache])
            # 模型升级不应让旧摘要目录成为撤图后的永久副本；不跨账号、来源或相册集合。
            try:
                for previous in cache.parent.iterdir():
                    if (not re.fullmatch(r'[0-9a-f]{64}-[0-9a-f]{64}', previous.name)
                            or previous.is_symlink() or not previous.is_dir()):
                        continue
                    if previous != cache:
                        prune_features(previous, live)
                    if family and cache == encoder.cache:
                        # 旧版共享任务的判定曾与本人向量混放；迁移时只删判定。
                        (previous / 'decisions-v1.json').unlink(missing_ok=True)
            except OSError:
                pass
        self.incremental = bool(self.decisions)
        missing = [i for i, key in enumerate(self.keys) if key not in self.decisions]
        self.work = sorted(set(missing).union(self.refs)) if missing else []

    def restore(self):
        data = json.loads(self.path.read_text('ascii'))
        saved = data['decisions']
        if not isinstance(saved, dict) or data['check'] != fingerprint([self.scope, saved]):
            return {}
        # 一次枚举代替逐张打开索引和解包 npz。特征被清理后仍能自动补算。
        files = {cache: set(os.listdir(cache)) for cache in self.live}
        hits = {}
        for i, key in enumerate(self.keys):
            row = self.rows[i]
            names = files[self.caches[i]]
            if row['stamp'] and key in saved:
                label, digest = saved[key]
                if (self.valid(label) and asset_index(row) in names and digest + '.npz' in names):
                    hits[key] = [label, digest]
        if not all(self.keys[i] in hits for i in self.refs):
            return {}
        self.pruned = len(saved) != len(hits)
        return hits

    def valid(self, label):
        if isinstance(label, list):
            return (len(label) >= 2 and label == sorted(set(label))
                    and all(type(k) is int and 0 <= k < self.classes for k in label))
        return type(label) is int and -1 <= label < self.classes

    def load(self, i):
        self.features[i], self.digests[i] = extract(self.encoder, self.rows[i], self.caches[i])

    def predict(self, indices, preview=False):
        # CLIP 只改变提取顺序，永不改变训练顺序、阈值或最终候选集合。
        rows = [self.rows[i] for i in indices]
        features = [self.features[i] for i in indices]
        if self.single:
            return classify_single(rows, features)
        return classify(rows, features, queries_only=preview or self.incremental, classes=self.classes)

    def finish(self):
        for cache in {self.caches[i] for i in self.work if not self.rows[i]['stamp']}:
            prune_features(cache, self.live[cache])
        if self.work or not self.incremental:
            matches = dict(self.predict(self.work))
            for i in self.work:
                key = self.keys[i]
                if key not in self.decisions:
                    self.decisions[key] = [matches.get(self.rows[i]['id'], -1), self.digests[i]]
        if self.work or self.pruned:
            data = dict(decisions=self.decisions, check=fingerprint([self.scope, self.decisions]))
            cache_write(self.path, lambda tmp: tmp.write(json.dumps(data).encode('ascii')))
        return [[row['id'], self.decisions[key][0]] for row, key in zip(self.rows, self.keys)
                if isinstance(self.decisions[key][0], list) or self.decisions[key][0] >= 0]


def main():
    if hasattr(os, 'nice') and os.nice(0) < 10:
        os.nice(10 - os.nice(0))
    os.umask(0o077)
    models, cache = map(Path, sys.argv[1:])
    encoder = Encoder(models, cache)
    scan = Scan(encoder, **json.loads(input()))
    send(work=scan.work, incremental=scan.incremental)
    for line in sys.stdin:
        msg = json.loads(line)
        if msg.get('finish'):
            try:
                send(matches=scan.finish())
            except ValueError:
                send(error='training')
            return
        if msg.get('preview'):
            try:
                send(matches=scan.predict(sorted(scan.features), preview=True))
            except Exception:
                send(matches=[])  # 预览是可选项，完整比对仍须继续。
            continue
        scan.load(msg['index'])
        send(ok=True)


if __name__ == '__main__':
    main()
