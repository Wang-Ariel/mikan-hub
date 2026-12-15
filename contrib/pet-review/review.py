"""双猫相册离线评估与候选复核，不写相册、不读取历史排除记录。"""
import argparse
import csv
import json
from datetime import date
from pathlib import Path

import numpy as np

from features import Encoder, digest
from inbox import collect
from recognition import METHODS, assess, folds, make_groups, near_duplicate, predict, reject_unfamiliar, temporal


def read_rows(path):
    root = path.resolve().parent
    with path.open(encoding='utf-8-sig', newline='') as src:
        rows = list(csv.DictReader(src))
    seen = {}
    for row in rows:
        role = row['role']
        if role not in ('album', 'candidate', 'holdout'):
            raise ValueError('只接受 album、candidate 或 holdout，不接受隐式排除标签')
        if role == 'album':
            if not row['label'].strip() or not row['date']:
                raise ValueError('相册样本需要身份与拍摄日')
        elif row['label']:
            raise ValueError('未知或留出样本不得携带训练标签')
        if row['date']:
            row['date'] = date.fromisoformat(row['date']).isoformat()
        src = (root / row['path']).resolve()
        if not src.is_relative_to(root) or not src.is_file():
            raise ValueError('图片必须位于清单目录内')
        key = digest(src)
        if key in seen:
            raise ValueError(f'检测到完全重复样本：{row["path"]}，请先核实')
        seen[key] = True
        row.update(source=src, key=key)
    return rows


def apply_feedback(rows, feedback):
    # 只处理独立候选；盲测和原相册标签不可通过反馈覆盖。
    if not feedback:
        return
    candidates = {r['key']: r for r in rows if r['role'] == 'candidate'}
    names = {r['label'] for r in rows if r['role'] == 'album'}
    seen = set()
    for path in feedback if isinstance(feedback, list) else [feedback]:
        with path.open(encoding='utf-8-sig', newline='') as src:
            reader = csv.DictReader(src)
            if not {'key', 'decision'}.issubset(reader.fieldnames or []):
                raise ValueError('反馈表缺少 key、decision 列')
            for item in reader:
                key, decision = item['key'], (item['decision'] or '').strip()
                if key in seen or key not in candidates:
                    raise ValueError('反馈重复、候选内容变化或不在当前清单中')
                seen.add(key)
                if not decision or decision == '未知':
                    continue
                row = candidates[key]
                if decision == '都不是':
                    row['role'] = 'rejected'
                elif decision in names and row['date']:
                    row.update(role='album', label=decision)
                else:
                    raise ValueError('只接受未知、都不是或明确的相册名；正样本必须有日期')


def run(manifest, models, out, cutoff, feedback=None, inbox=None, cache=None, pages=False,
        learn_rejections=False):
    rows = read_rows(manifest)
    feedback_files = feedback if isinstance(feedback, list) else ([feedback] if feedback else [])
    template = out / 'feedback-template.csv'
    reserved = {p.resolve() for p in (template, out / 'review.json', out / 'summary.json')}
    if any(p.resolve() in reserved for p in [manifest, *feedback_files]):
        raise ValueError('请将输入清单和填好的反馈另存，不要与输出文件同名')
    scan = collect(rows, manifest.resolve().parent, inbox) if inbox else {}
    labels = sorted({r['label'] for r in rows if r['role'] == 'album'})
    if len(labels) != 2 or set(labels) & {'未知', '都不是', '未推荐'}:
        raise ValueError('需要两个不同的宠物相册，且不能使用保留名称')
    apply_feedback(rows, feedback_files)
    out.mkdir(parents=True, exist_ok=True)
    y = np.array([labels.index(r['label']) if r['role'] == 'album' else -1 for r in rows])
    days = np.array([r['date'] for r in rows])
    encoder = Encoder(models, cache or out / 'cache')
    records = [encoder.get(r['source'], r['key']) for r in rows]
    whole, crop = np.stack([r['features'] for r in records]).transpose(1, 0, 2)
    prob = np.array([float(r['prob']) for r in records])
    blocked = np.array([bool(r['screen'] or r['multiple']) for r in records])
    known = np.flatnonzero(y >= 0)
    unknown = np.array([i for i, row in enumerate(rows) if row['role'] in ('candidate', 'holdout')], dtype=int)
    # 未知样本不参与折的构建，也不影响任何阈值。独立集额外剔除近重复。
    groups = np.arange(len(rows))
    groups[known] = known[make_groups(days[known], [records[i]['fingerprint'] for i in known], whole[known])]
    data = (y, groups, whole, crop, prob, blocked)
    negatives = np.array([i for i, r in enumerate(rows) if r['role'] == 'rejected'], dtype=int)
    extra_rejected = 0
    result = np.full((len(y), 3), -1, dtype=int)
    reasons = np.full(len(y), '人工明确排除', dtype='U40')
    for tr, te in folds(y, groups, known):
        result[te], reasons[te] = predict(data, tr, te)
    if len(unknown):
        result[unknown], reasons[unknown] = predict(data, known, unknown)
        for i in unknown:
            sim = whole[known] @ whole[i]
            if any(near_duplicate(sim[j], records[i]['fingerprint'], records[known[j]]['fingerprint'])
                   for j in np.flatnonzero(sim >= .90)):
                result[i] = -1
                reasons[i] = '疑似已有相册样本'

    if learn_rejections and len(negatives):
        # 独立留出与交叉验证不能被反馈门控改变。只在未确认的候选上试验。
        pending = np.array([i for i in unknown if rows[i]['role'] == 'candidate'], dtype=int)
        fit = np.r_[known, negatives]
        adjusted = groups.copy()
        adjusted[fit] = fit[make_groups(days[fit], [records[i]['fingerprint'] for i in fit], whole[fit])]
        mask = reject_unfamiliar((y, adjusted, whole, crop, prob, blocked), known, negatives,
                                 pending, result[pending, -1])
        extra_rejected = int(mask.sum())
        result[pending[mask], -1] = -1
        reasons[pending[mask]] = '与明确否定样本相似'

    def metrics(idx, preds):
        return {method: {'all': assess(y[idx], preds[:, j]),
                         'per_album': {name: assess(y[idx][y[idx] == k], preds[y[idx] == k, j])
                                       for k, name in enumerate(labels)}}
                for j, method in enumerate(METHODS)}
    report = {'scan': scan, 'album': len(known), 'days': len(set(days[known])), 'groups': len(set(groups[known])),
              'oof': metrics(known, result[known]), 'cache_hits': encoder.hits, 'new': encoder.misses}
    report['explicit_feedback'] = {'enabled': learn_rejections, 'negatives': len(negatives),
                                   'candidate_abstentions': extra_rejected}
    splits = {}
    if cutoff:
        splits['future'] = temporal(days, groups, known, date.fromisoformat(cutoff).isoformat())
    prior = known[[rows[i].get('prior', '') == '1' for i in known]]
    if len(prior):
        mask = np.isin(groups[known], groups[prior])
        splits['new_days'] = known[mask], known[~mask]
    for key, (tr, te) in splits.items():
        if len(te) == 0:
            raise ValueError('没有独立测试组')
        pred, _ = predict(data, tr, te)
        report[key] = {'train': len(tr), 'test': len(te), 'results': metrics(te, pred)}
    for role in ('holdout', 'candidate'):
        candidates = [i for i in unknown if rows[i]['role'] == role]
        idx = [i for i in candidates if reasons[i] != '疑似已有相册样本']
        report[role + '_duplicates'] = len(candidates) - len(idx)
        report[role] = {method: {s: int(np.sum(result[idx, j] == k))
                                for k, s in [(-1, '未推荐'), *enumerate(labels)]}
                        for j, method in enumerate(METHODS)}
    # 模板不覆盖已有反馈，也不把预测写成确认值。
    with template.open('w', encoding='utf-8-sig', newline='') as dest:
        writer = csv.writer(dest)
        writer.writerow(['key', 'decision'])
        writer.writerows((row['key'], '') for row in rows if row['role'] == 'candidate')
    output = []
    for i, row in enumerate(rows):
        output.append({'path': row['path'], 'date': row['date'], 'key': row['key'],
                       'role': row['role'], 'label': row['label'],
                       'choices': [labels[z] if z >= 0 else None for z in result[i]],
                       'reason': str(reasons[i]), 'cat_score': round(float(prob[i]), 3)})
    if pages:
        from pages import write_pages
        report['pages'] = write_pages(out, rows, output, labels)
    for name, payload in [('summary', report), ('review', output)]:
        (out / (name + '.json')).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding='utf-8')
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest', type=Path)
    parser.add_argument('--models', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--cutoff', help='另做时间切分，例如 2026-01-01')
    parser.add_argument('--feedback', type=Path, nargs='+', help='上一轮经人工填写的候选反馈表，可指定多页')
    parser.add_argument('--inbox', type=Path, help='清单目录下的待选图片子目录')
    parser.add_argument('--cache', type=Path, help='跨轮次复用的本机特征目录')
    parser.add_argument('--pages', action='store_true', help='生成带缩略图的私密离线复核页')
    parser.add_argument('--learn-rejections', action='store_true',
                        help='可选：将明确标为都不是的图片用于陌生对象过滤；仅影响候选')
    args = parser.parse_args()
    report = run(args.manifest, args.models, args.out, args.cutoff, args.feedback,
                 args.inbox, args.cache, args.pages, args.learn_rejections)
    print(json.dumps(report, ensure_ascii=False, indent=2))
