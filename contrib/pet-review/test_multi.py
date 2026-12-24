"""一到多只宠物：N=1 单目标、N=2 与原二分类一致、N=3 多类及同框合照。"""
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np

from features import Encoder, MODELS
from recognition import co_occurrence, predict, view_scores
from worker import NEITHER, Scan, classify, classify_single


class MultiPetTests(unittest.TestCase):
    def setUp(self):
        self.rows, self.features = [], []
        self.basis = np.eye(32)
        self.rng = np.random.default_rng(7)

    def sample(self, name, identity, label, *, multiple=False, mix=None, noise=.045):
        vector = self.basis[identity] + noise * self.rng.normal(size=32)
        if mix is not None:
            vector = vector + self.basis[mix]
        vector /= np.linalg.norm(vector)
        crop = self.basis[identity] + noise * self.rng.normal(size=32)
        crop /= np.linalg.norm(crop)
        n = len(self.rows)
        self.rows.append(dict(id=name, date=f'2025-{1 + n // 28:02d}-{1 + n % 28:02d}', label=label,
                              both=False, confirmed=False))
        self.features.append(dict(features=np.stack([vector, crop]), prob=.9, screen=False,
                                  multiple=multiple, fingerprint=np.uint64(self.rng.integers(2**63))))

    def references(self, classes, per=30):
        for i in range(per * classes):
            self.sample(f'ref-{i}', i % classes, i % classes)

    def test_one_pet_uses_single_target(self):
        self.references(1)
        self.sample('same', 0, -1)
        self.sample('stranger', 5, -1)
        self.sample('said-no', 0, NEITHER)
        self.assertEqual(dict(classify_single(self.rows, self.features)), {'same': 0})

    def test_two_pets_binary_path_unchanged(self):
        self.references(2)
        self.sample('a', 0, -1)
        self.sample('b', 1, -1)
        self.sample('stranger', 5, -1)
        matches = dict(classify(self.rows, self.features, classes=2))
        self.assertEqual(matches['a'], 0)
        self.assertEqual(matches['b'], 1)
        self.assertNotIn('stranger', matches)
        # 二分类时 view_scores 与原单一 SVM 完全一致：只有一个决策函数，margin 为其绝对值。
        y = np.array([r['label'] for r in self.rows])
        groups = np.arange(len(y))
        whole = np.stack([f['features'][0] for f in self.features])
        train = np.flatnonzero(y >= 0)
        query = np.flatnonzero(y < 0)
        pred, margin, _, _ = view_scores(whole, y, groups, train, query, 2)
        self.assertEqual(pred.tolist(), [0, 1, int(pred[2])])
        self.assertTrue((margin >= 0).all())

    def test_three_pets_multiclass(self):
        self.references(3)
        for k in range(3):
            self.sample(f'new-{k}', k, -1)
        self.sample('stranger', 7, -1)
        self.sample('said-no', 2, NEITHER)
        matches = dict(classify(self.rows, self.features, classes=3))
        self.assertEqual({k: matches.get(f'new-{k}') for k in range(3)}, {0: 0, 1: 1, 2: 2})
        self.assertNotIn('stranger', matches)
        self.assertNotIn('said-no', matches)

    def test_three_pets_out_of_fold_correction(self):
        self.references(3)
        # 放错相册的照片（实为 2，标在 0）由不含本图的训练折纠正。
        self.sample('wrong', 2, 0, noise=0)
        matches = dict(classify(self.rows, self.features, classes=3))
        self.assertEqual(matches['wrong'], 2)

    def test_predict_rejects_label_outside_classes(self):
        self.references(3)
        y = np.array([r['label'] for r in self.rows])
        whole = np.stack([f['features'][0] for f in self.features])
        data = (y, np.arange(len(y)), whole, whole, np.full(len(y), .9), np.zeros(len(y), dtype=bool))
        with self.assertRaises(ValueError):
            predict(data, np.flatnonzero(y >= 0), np.array([], dtype=int), 2)

    def test_three_pets_need_enough_groups_each(self):
        self.references(2)
        for i in range(3):
            self.sample(f'few-{i}', 2, 2)
        with self.assertRaises(ValueError):
            classify(self.rows, self.features, classes=3)

    def test_group_photo_reports_every_pet_in_frame(self):
        self.references(3)
        self.sample('pair', 0, -1, multiple=True, mix=1)
        self.sample('alone', 2, -1, multiple=True)
        matches = dict(classify(self.rows, self.features, classes=3))
        self.assertEqual(matches['pair'], [0, 1])
        self.assertNotIn('alone', matches, '只认出一只的多猫照片不作合照建议')

    def test_co_occurrence_skips_screen_and_missing_cat(self):
        self.references(2)
        self.sample('pair', 0, -1, multiple=True, mix=1)
        self.sample('screen', 0, -1, multiple=True, mix=1)
        y = np.array([r['label'] for r in self.rows])
        whole, crop = np.stack([f['features'] for f in self.features]).transpose(1, 0, 2)
        prob = np.full(len(y), .9)
        blocked = np.array([f['multiple'] for f in self.features])
        screen = np.zeros(len(y), dtype=bool)
        screen[-1] = True
        data = (y, np.arange(len(y)), whole, crop, prob, blocked)
        query = np.array([len(y) - 2, len(y) - 1])
        hits = co_occurrence(data, np.flatnonzero(y >= 0), query, 2, screen)
        self.assertEqual(hits.tolist(), [[True, True], [False, False]])

    def test_confirmed_third_pet_is_never_overridden(self):
        self.references(3)
        # 第 3 只宠物的人工确认：即使特征更像第 1 只，也必须保留人工判定。
        self.sample('confirmed', 0, 2, noise=0)
        self.rows[-1]['confirmed'] = True
        self.assertEqual(dict(classify(self.rows, self.features, classes=3))['confirmed'], 2)

    def test_group_reference_photo_stays_group(self):
        self.references(3)
        # 放在宠物 0 参考相册里的多猫照片：折外判定为同框，不当作宠物 0 单独照片。
        self.sample('ref-group', 0, 0, multiple=True, mix=1)
        self.assertEqual(dict(classify(self.rows, self.features, classes=3))['ref-group'], [0, 1])

    def scan_dir(self, root):
        for model in MODELS:
            (root / model).parent.mkdir(parents=True, exist_ok=True)
            (root / model).write_bytes(b'model')
        return Encoder(root, root)

    def test_neither_change_forces_full_recompare(self):
        from worker import asset_index
        self.references(2)
        self.sample('cand', 0, -1)
        self.sample('later', 1, -1)
        rows = [dict(row, stamp='v1') for row in self.rows]
        with TemporaryDirectory() as root:
            encoder = self.scan_dir(Path(root))
            cold = Scan(encoder, rows, 'pets')
            for i in cold.work:
                cold.features[i] = self.features[i]
                cold.digests[i] = f'{i:064x}'
                (encoder.cache / f'{i:064x}.npz').touch()
                (encoder.cache / asset_index(rows[i])).touch()
            cold.finish()
            self.assertTrue(Scan(encoder, rows, 'pets').incremental)
            marked = rows.copy()
            marked[-2] = dict(rows[-2], label=NEITHER)
            again = Scan(encoder, marked, 'pets')
            self.assertFalse(again.incremental, '新增「都不是」必须让增量基线失效')
            self.assertIn(len(rows) - 2, again.work, '负样本必须进入训练范围')

    def test_scan_caches_group_decisions(self):
        self.references(3)
        self.sample('pair', 0, -1, multiple=True, mix=1)
        self.sample('solo', 2, -1)
        rows = [dict(row, stamp='v1') for row in self.rows]
        with TemporaryDirectory() as root:
            root = Path(root)
            for model in MODELS:
                (root / model).parent.mkdir(parents=True)
                (root / model).write_bytes(b'model')
            encoder = Encoder(root, root)
            cold = Scan(encoder, rows, 'pets-3', classes=3)
            for i in cold.work:
                cold.features[i] = self.features[i]
                cold.digests[i] = f'{i:064x}'
                (encoder.cache / f'{i:064x}.npz').touch()
                from worker import asset_index
                (encoder.cache / asset_index(rows[i])).touch()
            first = dict(cold.finish())
            self.assertEqual(first['pair'], [0, 1])
            self.assertEqual(first['solo'], 2)
            warm = Scan(encoder, rows, 'pets-3', classes=3)
            self.assertEqual(warm.work, [])
            self.assertEqual(dict(warm.finish()), first)
            self.assertFalse(Scan(encoder, rows, 'pets-3', classes=2).incremental)
            with self.assertRaises(ValueError):
                Scan(encoder, rows, 'pets-3', classes=0)


if __name__ == '__main__':
    unittest.main()
