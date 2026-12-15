import unittest
from unittest.mock import patch

import numpy as np

from worker import classify, classify_single


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.rows = []
        self.features = []
        rng = np.random.default_rng(46)
        self.basis = np.eye(32)
        for i in range(60):
            self.sample(str(i), i % 2, i % 2, rng)

    def sample(self, name, identity, album, rng=None, *, both=False, confirmed=False, multiple=False):
        rng = rng or np.random.default_rng(len(self.rows))
        vector = self.basis[identity] + .045 * rng.normal(size=32)
        vector /= np.linalg.norm(vector)
        self.rows.append(dict(id=name, date=f'2025-{1+len(self.rows)//28:02d}-{1+len(self.rows)%28:02d}',
                              label=album, both=both, confirmed=confirmed))
        self.features.append(dict(features=np.stack([vector, vector]), prob=.9, screen=False,
                                  multiple=multiple, fingerprint=np.uint64(rng.integers(2**63))))

    def test_add_correction_overlap_and_abstain(self):
        self.sample('missing', 0, -1)
        # 无噪声原型被放错相册，应在不包含本图的训练折上匹配正确身份。
        self.sample('wrong', 0, 1)
        self.features[-1]['features'] = np.stack([self.basis[0]] * 2)
        self.sample('both', 1, -1, both=True)
        self.sample('group', 1, -1, multiple=True)
        self.sample('other', 2, -1)
        self.sample('explicit', 0, 1, confirmed=True)
        self.sample('rejected', 2, 2)
        matches = dict(classify(self.rows, self.features))
        self.assertEqual(matches['missing'], 0)
        self.assertEqual(matches['wrong'], 0)
        self.assertEqual(matches['both'], 1)
        self.assertEqual(matches['explicit'], 1)
        for key in ('other', 'group', 'rejected'):
            self.assertNotIn(key, matches)

    def test_no_self_votes(self):
        from recognition import predict
        seen = set()
        def inspect(data, tr, te):
            self.assertFalse(set(tr) & set(te))
            self.assertFalse(set(data[1][tr]) & set(data[1][te]))
            seen.update(te.tolist())
            return predict(data, tr, te)
        with patch('worker.predict', side_effect=inspect):
            classify(self.rows, self.features)
        self.assertEqual(seen, set(range(60)))

    def test_single_album_only_suggests_that_identity(self):
        # 只共享了身份 0 的相册：身份 1 的样本不在输入中，也绝不能被建议加入。
        rows, features = [], []
        for row, feat in zip(self.rows, self.features):
            if row['label'] == 0:
                rows.append(row)
                features.append(feat)
        self.rows, self.features = rows, features
        self.sample('same', 0, -1)
        self.sample('other-cat', 1, -1)
        self.sample('stranger', 3, -1)
        self.sample('group', 0, -1, multiple=True)
        self.sample('said-no', 0, 2)
        matches = dict(classify_single(self.rows, self.features))
        self.assertEqual(matches, {'same': 0})

    def test_single_album_needs_enough_days(self):
        rows = [r for r in self.rows if r['label'] == 0][:10]
        feats = [f for r, f in zip(self.rows, self.features) if r['label'] == 0][:10]
        with self.assertRaises(ValueError):
            classify_single(rows, feats)

    def test_too_few_examples(self):
        with self.assertRaises(ValueError):
            classify(self.rows[:10], self.features[:10])


if __name__ == '__main__':
    unittest.main()
