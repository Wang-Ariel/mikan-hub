import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import numpy as np

from features import Encoder, MODELS
from worker import Scan, asset_index, classify, classify_single
from PIL import Image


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

    def test_single_album_preview_and_delta(self):
        self.sample('candidate', 0, -1)
        self.sample('other', 3, -1)
        indices = [i for i, row in enumerate(self.rows) if row['label'] != 1]
        rows = [dict(self.rows[i], stamp='v1') for i in indices]
        features = [self.features[i] for i in indices]
        with TemporaryDirectory() as root:
            root = Path(root)
            for model in MODELS:
                (root / model).parent.mkdir(parents=True)
                (root / model).write_bytes(b'model')
            encoder = Encoder(root, root)
            cold = Scan(encoder, rows[:-1], 'shared', single=True)
            for i in cold.work:
                cold.features[i] = features[i]
                cold.digests[i] = str(i)
                (encoder.cache / asset_index(rows[i])).touch()
                (encoder.cache / f'{i}.npz').touch()
            self.assertEqual(cold.predict(cold.work, preview=True), [['candidate', 0]])
            self.assertFalse(cold.path.exists(), '预览不得发布判定基线')
            cold.finish()
            delta = Scan(encoder, rows, 'shared', single=True)
            self.assertTrue(delta.incremental)
            self.assertNotIn(len(rows) - 2, delta.work)
            for i in delta.work:
                delta.features[i] = features[i]
                delta.digests[i] = str(i)
            self.assertEqual(delta.finish(), classify_single(rows, features))

    def test_incremental_parity_and_invalidation(self):
        self.sample('candidate', 0, -1)
        self.sample('abstain', 3, -1)
        self.sample('added', 1, -1)
        rows = [dict(row, stamp='v1') for row in self.rows]
        with TemporaryDirectory() as root:
            root = Path(root)
            for model in MODELS:
                (root / model).parent.mkdir(parents=True)
                (root / model).write_bytes(b'model')
            encoder = Encoder(root, root)
            # 模拟 ONNX 输出，使用真实特征文件、分组、折外预测和二次分类器。
            def vector(im):
                rec = self.features[im.getpixel((0, 0))[0]]
                return dict(rec, features=np.pad(rec['features'], ((0, 0), (0, 352))))

            def run(scan):
                for i in reversed(scan.work):
                    with patch('worker.receive_image', return_value=Image.new('RGB', (2, 2), (i, 0, 0))):
                        scan.load(i)
                return scan.finish()

            with patch.object(encoder, 'extract', side_effect=vector) as infer:
                first = run(Scan(encoder, rows[:-1], 'pair'))
                self.assertIn(['candidate', 0], first)
                self.assertNotIn('abstain', dict(first))
                self.assertEqual(infer.call_count, len(rows) - 1)
                infer.reset_mock()
                warm = Scan(encoder, rows[:-1], 'pair')
                self.assertEqual(warm.work, [])
                with patch('worker.classify', side_effect=AssertionError), patch('worker.extract', side_effect=AssertionError):
                    self.assertEqual(run(warm), first)
                delta = Scan(encoder, rows, 'pair')
                self.assertEqual(delta.work, list(range(60)) + [62])
                with patch('worker.folds', side_effect=AssertionError):
                    result = run(delta)
                self.assertEqual(infer.call_count, 1)
                self.assertEqual(result, classify(rows, self.features))
                full = Scan(encoder, rows, 'pair', full=True)
                self.assertEqual(len(full.work), len(rows))
                self.assertEqual(run(full), result)
                self.assertEqual(infer.call_count, 1, '重比对仍可复用特征')
                for i, change in [(0, {'stamp': 'changed'}), (1, {'label': 0}), (60, {'label': 2})]:
                    changed = rows.copy()
                    changed[i] = dict(rows[i], **change)
                    self.assertFalse(Scan(encoder, changed, 'pair').incremental)
                self.assertFalse(Scan(encoder, rows, 'new-config').incremental)
                self.assertFalse(Scan(encoder, rows, 'pair', single=True).incremental)
                self.assertNotIn('candidate', dict(run(Scan(encoder, rows[:60] + rows[61:], 'pair'))))
                changed = rows.copy()
                changed[61] = dict(rows[61], stamp='v2')
                self.assertIn(61, Scan(encoder, changed, 'pair').work)
                index = encoder.cache / asset_index(rows[61])
                feature = encoder.cache / (index.read_text('ascii') + '.npz')
                feature.unlink()
                self.assertIn(61, Scan(encoder, rows, 'pair').work)
                self.assertEqual(run(Scan(encoder, rows, 'pair')), result)
                feature.write_bytes(b'broken')
                self.assertEqual(run(Scan(encoder, rows, 'pair', full=True)), result)
                full.path.write_text('{', encoding='ascii')
                self.assertFalse(Scan(encoder, rows, 'pair').incremental)
                (root / MODELS[0]).write_bytes(b'changed')
                self.assertNotEqual(encoder.cache, Encoder(root, root).cache)

    def test_too_few_examples(self):
        with self.assertRaises(ValueError):
            classify(self.rows[:10], self.features[:10])


if __name__ == '__main__':
    unittest.main()
