import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from features import Encoder, MODELS, cat_crop, digest
from recognition import folds, make_groups, near_duplicate, predict, support_threshold, temporal
from review import apply_feedback, read_rows


class OfflineTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_blocked_threshold_matches_dense_with_partial_last_block(self):
        own = np.random.default_rng(9).normal(size=(263, 24)).astype(np.float32)
        own /= np.linalg.norm(own, axis=1, keepdims=True)
        own[128] = own[0]
        dense = own @ own.T
        np.fill_diagonal(dense, -1)
        expected = np.quantile(np.sort(dense, axis=1)[:, -3:].mean(axis=1), .15)
        for size in (1, 7, 128):
            self.assertAlmostEqual(support_threshold(own, size), expected, places=6)
        with self.assertRaises(ValueError):
            support_threshold(own[:3])

    def test_unknown_is_neither_negative_nor_positive(self):
        for label in ['', '未知']:
            rows = [{'role': 'album', 'label': 'A'}, {'role': 'album', 'label': 'B'},
                    {'role': 'candidate', 'key': 'x', 'date': '2025-01-01', 'label': ''}]
            fp = self.root / 'feedback.csv'
            fp.write_text('key,decision\nx,' + label + '\n', encoding='utf8')
            apply_feedback(rows, fp)
            self.assertEqual(rows[-1]['role'], 'candidate')
            self.assertEqual(rows[-1]['label'], '')

    def test_explicit_feedback_and_holdout_protection(self):
        rows = [{'role': 'album', 'label': 'A'}, {'role': 'album', 'label': 'B'},
                {'role': 'holdout', 'key': 'blind'}, {'role': 'candidate', 'key': 'x', 'date': '2025-01-01'},
                {'role': 'candidate', 'key': 'y'}]
        fp = self.root / 'feedback.csv'
        fp.write_text('key,decision\nx,B\ny,都不是\n', encoding='utf8')
        apply_feedback(rows, fp)
        self.assertEqual((rows[3]['role'], rows[3]['label']), ('album', 'B'))
        self.assertEqual(rows[4]['role'], 'rejected')
        fp.write_text('key,decision\nblind,A\n', encoding='utf8')
        with self.assertRaises(ValueError):
            apply_feedback(rows, fp)

    def test_no_duplicate_training_or_holdout(self):
        fp = self.root / 'a.csv'
        (self.root / 'a.jpg').write_bytes(b'abc')
        fp.write_text('path,date,label,role\na.jpg,2025-01-01,A,album\na.jpg,,,holdout\n', encoding='utf8')
        with self.assertRaisesRegex(ValueError, '重复'):
            read_rows(fp)

    def test_reencoded_holdout(self):
        self.assertTrue(near_duplicate(.975, 2, 3))
        self.assertFalse(near_duplicate(.975, 0, 255))
        self.assertFalse(near_duplicate(.72, 2, 3))

    def test_date_and_near_duplicate_groups(self):
        v = np.eye(5)
        v[2] = v[1]
        days = np.array(['2025-01-01', '2025-01-01', '2026-02-01', '2025-02-01', '2026-01-01'])
        groups = make_groups(days, np.arange(5), v)
        self.assertEqual(len(set(groups[:3])), 1)
        train, query = temporal(days, groups, np.arange(5), '2026-01-01')
        self.assertEqual(train.tolist(), [3])
        self.assertEqual(query.tolist(), [2, 4])

    def test_cache_depends_on_content_and_models(self):
        for path in MODELS:
            target = self.root / path
            target.parent.mkdir(parents=True)
            target.write_bytes(b'test')
        im = self.root / 'sample.png'
        rec = dict(features=np.ones((2, 384)), prob=.9, screen=False, multiple=False, fingerprint=1)
        with patch.object(Encoder, 'extract', return_value=rec) as extract:
            encoder = Encoder(self.root, self.root / 'cache')
            for color in ('red', 'red', 'blue'):
                Image.new('RGB', (60, 60), color).save(im)
                encoder.get(im, digest(im))
            self.assertEqual((encoder.hits, encoder.misses), (1, 2))
            (self.root / MODELS[0]).write_bytes(b'new model')
            Encoder(self.root, self.root / 'cache').get(im, digest(im))
            self.assertEqual(extract.call_count, 3)

    def test_multiple_cats_and_screen(self):
        im = Image.new('RGB', (180, 120))
        boxes = np.array([[100, 160, 250, 330, .8, 15], [310, 200, 520, 450, .7, 15],
                          [0, 0, 400, 500, .9, 62]])
        _, _, screen, multiple = cat_crop(im, boxes)
        self.assertTrue(screen and multiple)
        self.assertEqual(cat_crop(im, boxes[2:])[1], 0.)

    def test_strict_gates_and_no_leakage(self):
        y = np.array([0, 1] * 15 + [-1] * 4)
        groups = np.arange(len(y))
        z = np.eye(2)[np.maximum(0, y)]
        crop = z.copy()
        crop[-1] = [0, 1]
        prob = np.ones(len(y))
        prob[-4] = 0
        blocked = np.zeros(len(y), bool)
        blocked[-3] = True
        data = y, groups, z, crop, prob, blocked
        known = np.arange(30)
        for tr, te in folds(y, groups, known):
            self.assertFalse(set(groups[tr]) & set(groups[te]))
        result, _ = predict(data, known, np.arange(30, 34))
        self.assertEqual(result[:, 2].tolist(), [-1, -1, 0, -1])
        with self.assertRaises(ValueError):
            predict(data, known, np.array([0]))
        with self.assertRaises(ValueError):
            predict(data, np.arange(31), np.array([33]))


if __name__ == '__main__':
    unittest.main()
