"""将明确的人工反馈与同一图库的相册归属快照对账。只生成本地清单。"""
import argparse
from collections import Counter
import csv
import json
from pathlib import Path
import re


def feedback_rows(files, labels):
    if len(set(labels)) != 2 or any(not x.strip() or x != x.strip() or x in ('都不是', '未知')
                                    or x.startswith(('=', '+', '-', '@')) or not x.isprintable() for x in labels):
        raise ValueError('需要两个不同、可用的相册名')
    decisions = {}
    for path in files:
        with path.open(encoding='utf-8-sig', newline='') as stream:
            reader = csv.DictReader(stream)
            if not {'key', 'decision'} <= set(reader.fieldnames or []):
                raise ValueError('缺少反馈列')
            for row in reader:
                key = row['key']
                label = (row['decision'] or '').strip()
                if not re.fullmatch('[0-9a-f]{64}', key or '') or label not in (*labels, '都不是', '未知', ''):
                    raise ValueError('无法识别反馈内容')
                if key in decisions:
                    raise ValueError('同一张照片有多条反馈，请先核对版本')
                decisions[key] = label
    return decisions


def reconcile(decisions, memberships, labels):
    """缺失归属信息不能当作未入册。已属于另一个相册时不建议移动。"""
    records = []
    counts = Counter()
    for key, label in decisions.items():
        current = memberships.get(key)
        if label in ('', '未知'):
            status = '未知'
        elif label == '都不是':
            status = '明确排除'
        elif label not in labels:
            raise ValueError('无效相册名')
        elif not isinstance(current, list) or any(item not in labels for item in current):
            status = '归属待核'
        elif label in current:
            status = '已在目标相册' if set(current) == {label} else '同时在两册'
        elif current:
            status = '只在另一册'
        else:
            status = '待加入'
        counts[status] += 1
        records.append({'key': key, 'decision': label, 'status': status})
    return records, dict(counts)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--feedback', nargs='+', required=True, type=Path)
    parser.add_argument('--labels', nargs=2, required=True)
    parser.add_argument('--membership', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    reviews = feedback_rows(args.feedback, args.labels)
    memberships = json.loads(args.membership.read_text(encoding='utf-8-sig'))
    if not isinstance(memberships, dict):
        raise ValueError('相册快照格式错误')
    records, stats = reconcile(reviews, memberships, args.labels)
    with args.out.open('x', encoding='utf-8-sig', newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=['key', 'decision', 'status'])
        writer.writeheader()
        writer.writerows(records)
    print(json.dumps(stats, ensure_ascii=False))


if __name__ == '__main__':
    main()
