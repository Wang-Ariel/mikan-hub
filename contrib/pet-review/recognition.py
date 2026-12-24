"""按日期和近重复分组；每一折只从训练数据中拟合身份和阈值。支持一到多只宠物。"""
from collections import Counter

import numpy as np
from sklearn.model_selection import StratifiedGroupKFold
from sklearn.svm import SVC


METHODS = ('整图二选一', '裁剪严格版', '双视角复核')


def near_duplicate(score, first, second):
    return score >= .985 or (score >= .90 and (int(first) ^ int(second)).bit_count() <= 6)


def make_groups(dates, fingerprints, whole):
    """同日、跨日近重复均不得跨训练/测试；分块计算限制内存。"""
    group = list(range(len(dates)))
    def root(i):
        while group[i] != i:
            group[i] = group[group[i]]
            i = group[i]
        return i
    first = {}
    for i, day in enumerate(dates):
        if day:
            group[i] = root(first.setdefault(day, i))
    for start in range(0, len(dates), 128):
        sim = whole[start:start + 128] @ whole.T
        for offset, j in zip(*np.where(sim >= .90)):
            i = start + int(offset)
            if j >= i:
                continue
            if near_duplicate(sim[offset, j], fingerprints[i], fingerprints[j]):
                group[root(i)] = root(int(j))
    return np.array([root(i) for i in range(len(group))])


def assess(truth, pred):
    return {'correct': int(np.sum(pred == truth)),
            'wrong': int(np.sum((pred >= 0) & (pred != truth))),
            'abstained': int(np.sum(pred < 0))}


def support_threshold(own, block_size=128):
    """按行分块、原地取前三，避免为所有拍摄组构造和排序完整方阵。"""
    if len(own) < 4:
        raise ValueError('至少需要四个拍摄组')
    means = np.empty(len(own), dtype=own.dtype)
    for start in range(0, len(own), block_size):
        ref = own[start:start + block_size] @ own.T
        row = np.arange(len(ref))
        ref[row, start + row] = -1
        ref.partition(-3, axis=1)
        top = ref[:, -3:]
        top.sort(axis=1)
        means[start:start + len(ref)] = top.mean(axis=1)
        del top, ref
    return np.quantile(means, .15)


def class_centers(vectors, y, groups, train, classes=2):
    """每组一个向量，按类求留一法支持阈值。只用训练组。"""
    centers, labels = [], []
    for k in range(classes):
        idx = train[y[train] == k]
        for g in np.unique(groups[idx]):
            avg = vectors[idx[groups[idx] == g]].mean(axis=0)
            centers.append(avg / max(np.linalg.norm(avg), 1e-8))
            labels.append(k)
    centers = np.stack(centers)
    labels = np.array(labels)
    thresholds = np.array([support_threshold(centers[labels == k]) for k in range(classes)])
    return centers, labels, thresholds


def class_support(block, centers, labels, thresholds):
    """每行对每一类：最相近三个拍摄组中心的平均相似度减去该类阈值（传零即为原始相似度）。"""
    distances = block @ centers.T
    out = np.empty((len(block), len(thresholds)))
    for k in range(len(thresholds)):
        out[:, k] = np.sort(distances[:, labels == k], axis=1)[:, -3:].mean(axis=1) - thresholds[k]
    return out


def view_scores(vectors, y, groups, train, query, classes=2):
    # 特征已 L2 归一化。按拍摄组加权，避免一组连拍决定整个类别。
    repeats = Counter(zip(y[train], groups[train]))
    weights = np.array([1 / repeats[y[i], groups[i]] for i in train])
    for k in range(classes):
        mask = y[train] == k
        if len(set(groups[train][mask])) < 6:
            raise ValueError('每只宠物至少需要 6 个独立训练组，建议增加不同日期的清晰照片')
        weights[mask] *= len(train) / (classes * weights[mask].sum())
    if classes == 2:
        models = [SVC(kernel='linear', C=2).fit(vectors[train], y[train], sample_weight=weights)]
    else:
        # 多只宠物：一对其余线性 SVM，每个模型内正负两侧权重相等。
        models = []
        for k in range(classes):
            target = (y[train] == k).astype(int)
            w = weights.copy()
            w[target == 1] *= w[target == 0].sum() / w[target == 1].sum()
            models.append(SVC(kernel='linear', C=2).fit(vectors[train], target, sample_weight=w))
    # 每组一个向量，取最相近的三个不同拍摄组。只用训练组留一法校准阈值。
    centers, labels, thresholds = class_centers(vectors, y, groups, train, classes)

    # 候选数量可以远大于训练集。每个视角只拟合一次，分块计算近邻矩阵。
    pred = np.empty(len(query), dtype=int)
    margin = np.empty(len(query))
    vote = np.empty(len(query), dtype=int)
    relative = np.empty(len(query))
    for start in range(0, len(query), 256):
        part = slice(start, start + 256)
        block = vectors[query[part]]
        if classes == 2:
            score = models[0].decision_function(block)
            pred[part] = score > 0
            margin[part] = np.abs(score)
        else:
            score = np.column_stack([m.decision_function(block) for m in models])
            order = np.sort(score, axis=1)
            pred[part] = np.argmax(score, axis=1)
            # 与二分类同尺度：两类对称时 (最高 - 次高) / 2 恰为 |score|。
            margin[part] = (order[:, -1] - order[:, -2]) / 2
        distances = block @ centers.T
        vote[part] = (labels[np.argsort(distances, axis=1)[:, -5:]] == pred[part, None]).sum(axis=1)
        for k in range(classes):
            selected = pred[part] == k
            nearest = np.sort(distances[selected][:, labels == k], axis=1)[:, -3:]
            relative[part][selected] = nearest.mean(axis=1) - thresholds[k]
    return pred, margin, vote, relative


def predict(data, train, query, classes=2):
    y, groups, whole, crop, prob, blocked = data
    if set(groups[train]) & set(groups[query]):
        raise ValueError('训练和测试中存在相同拍摄组')
    if classes < 2 or not np.isin(y[train], np.arange(classes)).all():
        raise ValueError('未标注样本不能进入训练集')
    good = train[~blocked[train] & (prob[train] >= .25)]
    a, am, av, ar = view_scores(whole, y, groups, good, query, classes)
    b, bm, bv, br = view_scores(crop, y, groups, good, query, classes)
    allowed = ~blocked[query]
    strong = (prob[query] >= .25) & (bm >= .5) & (bv >= 4) & (br >= 0)
    baseline = np.where(allowed & strong, b, -1)
    # 检测框不可靠时，需全图和裁剪同时确认。完全没有猫证据时拒绝兜底。
    agreement = (a == b) & (av >= 4) & (bv >= 4) & (am >= .55) & (bm >= .45)
    support = (ar >= 0) & (br >= -.035)
    extra = (prob[query] >= .08) & agreement & support
    conflict = (a != b) & (am >= .5)
    accept = allowed & ~conflict & (strong | extra)
    reason = np.select([~allowed, prob[query] < .08, conflict, accept & strong, accept & extra],
                       ['多猫或屏幕', '未可靠检出猫', '两种视角冲突', '主体匹配', '双视角补回'], default='身份依据不足')
    return np.column_stack([a, baseline, np.where(accept, b, -1)]), reason


def class_floor(centers, labels, classes):
    """每只宠物的同框下限：其他宠物的单独照片对它能达到的相似度（95 分位）。"""
    floors = np.full(classes, np.inf)
    for k in range(classes):
        other = centers[labels != k]
        if len(other):
            top = np.sort(other @ centers[labels == k].T, axis=1)[:, -3:].mean(axis=1)
            floors[k] = np.quantile(top, .95)
    return floors


def co_occurrence(data, train, query, classes, screen):
    """多只宠物同框（合照）：返回 query × classes 的布尔矩阵，单行至少两只才算命中。

    单宠识别会拒绝多猫照片；这里只看检测到多只、非屏幕的照片：裁剪视角的主体必须达到
    本宠阈值（与双视角补回同样留 0.035 余量），整图视角对其他每只宠物需高于「其他宠物单独照片」能达到的相似度。
    """
    y, groups, whole, crop, prob, blocked = data
    out = np.zeros((len(query), classes), dtype=bool)
    good = train[~blocked[train] & (prob[train] >= .25)]
    eligible = (prob[query] >= .25) & ~screen[query]
    if classes < 2 or not eligible.any():
        return out
    w_centers, w_labels, _ = class_centers(whole, y, groups, good, classes)
    floors = class_floor(w_centers, w_labels, classes)
    c_model = class_centers(crop, y, groups, good, classes)
    for start in range(0, len(query), 256):
        part = slice(start, start + 256)
        rows = query[part]
        members = class_support(whole[rows], w_centers, w_labels, np.zeros(classes)) >= floors
        c = class_support(crop[rows], *c_model)
        top = np.argmax(c, axis=1)
        strong = c[np.arange(len(rows)), top] >= -.035
        members[np.arange(len(rows)), top] |= strong
        members &= strong[:, None] & eligible[part, None]
        members[members.sum(axis=1) < 2] = False
        out[part] = members
    return out


def reject_unfamiliar(data, known, negatives, query, predictions):
    """仅使用明确的「都不是」，对本轮未知照片做可选二次过滤，不更改现有评估口径。"""
    y, groups, whole, crop, prob, blocked = data
    if (not (y[known] >= 0).all() or np.any(y[negatives] >= 0)
            or set(query) & (set(known) | set(negatives))):
        raise ValueError('训练标签或查询集合冲突')
    mask = np.zeros(len(query), dtype=bool)
    if not len(negatives):
        return mask
    fit = np.r_[known[~blocked[known] & (prob[known] >= .25)], negatives]
    target = (y[fit] >= 0).astype(int)
    repeats = Counter(zip(y[fit], groups[fit]))
    weights = np.array([1 / repeats[y[i], groups[i]] for i in fit])
    if not target.any():
        raise ValueError('缺少有效正样本')
    weights[target == 0] *= min(8., weights[target == 1].sum() / weights[target == 0].sum())

    def joint(idx):
        return np.concatenate((whole[idx], crop[idx]), axis=1) / np.sqrt(2.)

    eligible = np.flatnonzero(predictions >= 0)
    if not len(eligible):
        return mask
    model = SVC(kernel='linear', C=2).fit(joint(fit), target, sample_weight=weights)
    for start in range(0, len(eligible), 256):
        selected = eligible[start:start + 256]
        mask[selected] = model.decision_function(joint(query[selected])) <= 0
    return mask


def folds(y, groups, known, n=5):
    cv = StratifiedGroupKFold(n_splits=n, shuffle=True, random_state=41)
    for tr, te in cv.split(known, y[known], groups[known]):
        yield known[tr], known[te]


def temporal(dates, groups, known, cutoff):
    late = known[dates[known] >= cutoff]
    early = known[(dates[known] < cutoff) & ~np.isin(groups[known], groups[late])]
    if not len(late) or not len(early):
        raise ValueError('时间切分没有有效的训练或测试样本')
    return early, late
