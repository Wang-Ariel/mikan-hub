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
        self.sample('rejected', 2, -2)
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
        def inspect(data, tr, te, *rest):
            self.assertFalse(set(tr) & set(te))
            self.assertFalse(set(data[1][tr]) & set(data[1][te]))
            seen.update(te.tolist())
            return predict(data, tr, te, *rest)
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
        self.sample('said-no', 0, -2)
        matches = dict(classify_single(self.rows, self.features))
        self.assertEqual(matches, {'same': 0})

    def test_single_album_needs_enough_days(self):
        rows = [r for r in self.rows if r['label'] == 0][:10]
        feats = [f for r, f in zip(self.rows, self.features) if r['label'] == 0][:10]
        with self.assertRaises(ValueError):
            classify_single(rows, feats)

    def test_single_score_at_threshold_is_independent_of_query_count(self):
        self.sample('edge', 0, -1)
        ids = [i for i, row in enumerate(self.rows) if row['label'] == 0]
        rows = [self.rows[i] for i in ids]
        feats = [dict(self.features[i], features=self.features[i]['features'].astype('f')) for i in ids]
        query = dict(self.features[-1], features=self.features[-1]['features'].astype('f'))
        centers = np.stack([f['features'][0] for f in feats]).astype('d')
        centers /= np.linalg.norm(centers, axis=1, keepdims=True)
        boundary = np.sort(np.einsum('ij,j->i', centers, query['features'][0], optimize=False))[-3:].mean()
        for threshold, expected in [(boundary, True), (np.nextafter(boundary, np.inf), False)]:
            with patch('worker.support_threshold', return_value=threshold), patch('worker.near_duplicate', return_value=False):
                for n in (1, 2, 256, 257):
                    batch = [dict(self.rows[-1], id=str(i)) for i in range(n)]
                    self.assertEqual(len(classify_single(rows + batch, feats + [query] * n)), n if expected else 0)

    def test_separate_shared_vectors_even_for_identical_content(self):
        rows = [dict(row, stamp='v1', sharedRef=i != 0) for i, row in enumerate(self.rows) if row['label'] == 0]
        with TemporaryDirectory() as root:
            root = Path(root)
            for model in MODELS:
                (root / model).parent.mkdir(parents=True)
                (root / model).write_bytes(b'model')
            encoder = Encoder(root, root)
            def vector(im):
                rec = self.features[im.getpixel((0, 0))[0]]
                return dict(rec, features=np.pad(rec['features'], ((0, 0), (0, 352))))

            def run(scan):
                for i in scan.work:
                    # 本人的第 0 张与他人的第 1 张内容相同，但缓存生命周期不同。
                    image = Image.new('RGB', (2, 2), (max(0, i - 1) * 2, 0, 0))
                    with patch('worker.receive_image', return_value=image):
                        scan.load(i)
                scan.finish()

            with patch.object(encoder, 'extract', side_effect=vector):
                old_baseline = encoder.cache / 'decisions-v1.json'
                old_baseline.write_text('{}', encoding='ascii')
                cold = Scan(encoder, rows, 'shared', single=True, family=True)
                run(cold)
                self.assertFalse(old_baseline.exists())
                own_index = encoder.cache / asset_index(rows[0])
                shared_index = encoder.shared_cache / asset_index(rows[1])
                self.assertEqual(own_index.read_bytes(), shared_index.read_bytes())
                name = own_index.read_text('ascii') + '.npz'
                self.assertTrue((encoder.cache / name).is_file())
                self.assertTrue((encoder.shared_cache / name).is_file())
                self.assertFalse((encoder.cache / shared_index.name).exists())
                self.assertEqual(cold.path.parent, encoder.shared_cache)
                self.assertEqual(Scan(encoder, rows, 'shared', single=True, family=True).work, [])
                # 仅清共享侧后，本人向量仍能直接命中，不能再次索取缩略图。
                encoder.shared_cache.rename(root / 'revoked')
                retry = Scan(encoder, rows, 'shared', single=True, family=True)
                self.assertFalse(retry.incremental)
                with patch('worker.receive_image', side_effect=AssertionError):
                    retry.load(0)
                self.assertEqual(encoder.hits, 1)

    def test_shared_reference_gc_without_snapshot(self):
        rows = [dict(row, stamp='v1', sharedRef=True) for row in self.rows if row['label'] == 0]
        with TemporaryDirectory() as root:
            root = Path(root)
            for model in MODELS:
                (root / model).parent.mkdir(parents=True)
                (root / model).write_bytes(b'model')
            encoder = Encoder(root, root)
            cache = encoder.shared_cache
            cache.mkdir(parents=True)
            # 仍可编辑同一本共享相册；两个不同的资产共用同一内容摘要。
            def seed(row, hex_char):
                index = cache / asset_index(row)
                index.write_text(hex_char * 64, encoding='ascii')
                vector = cache / (hex_char * 64 + '.npz')
                vector.touch()
                return index, vector

            removed, orphan = seed(rows[0], 'a')
            duplicate, shared = seed(rows[1], 'b')
            kept, _ = seed(rows[2], 'b')
            old, old_vector = seed(dict(rows[3], stamp='v0'), 'c')
            new, new_vector = seed(rows[3], 'd')
            unrelated = cache / 'other.npz'
            unrelated.touch()
            prior = cache.parent / ('1' * 64 + '-' + '2' * 64)
            prior.mkdir()
            (prior / removed.name).write_bytes(removed.read_bytes())
            (prior / orphan.name).touch()
            scan = Scan(encoder, rows[2:], 'shared', single=True, family=True)
            self.assertEqual(list(prior.iterdir()), [])
            self.assertFalse(scan.path.exists())
            for file in (removed, orphan, duplicate, old, old_vector):
                self.assertFalse(file.exists(), file.name)
            for file in (kept, shared, new, new_vector, unrelated):
                self.assertTrue(file.exists(), file.name)
            # 全部撤图导致无法训练时，特征也应已被回收。
            with self.assertRaises(ValueError):
                Scan(encoder, [], 'shared', single=True, family=True).finish()
            self.assertEqual(list(cache.iterdir()), [unrelated])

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
                for i, change in [(0, {'stamp': 'changed'}), (1, {'label': 0}), (60, {'label': -2})]:
                    changed = rows.copy()
                    changed[i] = dict(rows[i], **change)
                    self.assertFalse(Scan(encoder, changed, 'pair').incremental)
                self.assertFalse(Scan(encoder, rows, 'new-config').incremental)
                self.assertFalse(Scan(encoder, rows, 'pair', single=True).incremental)
                self.assertNotIn('candidate', dict(run(Scan(encoder, rows[:60] + rows[61:], 'pair'))))
                changed = rows.copy()
                changed[61] = dict(rows[61], stamp='v2')
                self.assertIn(61, Scan(encoder, changed, 'pair').work)
                self.assertEqual(run(Scan(encoder, rows, 'pair')), result)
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
