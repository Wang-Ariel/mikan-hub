import csv
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

from features import digest
from inbox import collect
from pages import write_pages
from recognition import predict
from review import apply_feedback, run


class BatchReviewTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.folder = self.root / 'incoming'
        self.folder.mkdir()

    def picture(self, name, color='blue'):
        p = self.folder / name
        p.parent.mkdir(parents=True, exist_ok=True)
        Image.new('RGB', (42, 36), color).save(p)
        return p

    def test_nested_inbox_and_bad_files(self):
        im = self.picture('sub/2024-02-29_a.jpg')
        self.picture('no-date.png', 'red')
        (self.folder / 'dup.jpg').write_bytes(im.read_bytes())
        (self.folder / 'broken.jpeg').write_bytes(b'not an image')
        rows = []
        stats = collect(rows, self.root, 'incoming')
        self.assertEqual(stats['duplicates'], 1)
        self.assertEqual(stats['added'], 2)
        self.assertEqual(stats['unreadable'], ['incoming/broken.jpeg'])
        self.assertTrue(all(row['role'] == 'candidate' and not row['label'] for row in rows))
        self.assertEqual(stats['undated'], 1)
        self.assertEqual(sorted(row['date'] for row in rows), ['', '2024-02-29'])

    def test_reject_outside_and_mixed_inputs(self):
        for bad in ('.', '..', 'absent'):
            with self.assertRaises(ValueError):
                collect([], self.root, bad)
        with self.assertRaises(ValueError):
            collect([{'role': 'album', 'source': self.picture('a.jpg')}], self.root, 'incoming')

    def test_pages_only_include_candidates(self):
        path = self.picture('private-filename.jpg')
        row = {'source': path, 'key': digest(path), 'date': '2024-01-01'}
        out = [{'role': role, 'choices': [None], 'reason': '未知'}
               for role in ['holdout', 'album', 'candidate', 'rejected', 'candidate']]
        with patch('pages.PAGE_SIZE', 1):
            pages = write_pages(self.root, [row] * 5, out, ['A', '</script>'])
        self.assertEqual(len(pages), 2)
        page = (self.root / pages[0]).read_text(encoding='utf8')
        self.assertNotIn(path.name, page)
        self.assertIn('\\u003c/script>', page)
        self.assertNotIn('/*DATA*/null', page)
        self.assertEqual(page.count(row['key']), 1)
        self.assertIn("default-src 'none'", page)
        path.write_bytes(b'changed')
        with self.assertRaises(ValueError):
            write_pages(self.root, [row], [out[2]], ['A', 'B'])

    def test_feedback_roundtrip_across_pages(self):
        inputs = []
        rows = [{'role': 'album', 'label': x} for x in 'AB']
        for k, decision in enumerate(('B', '', '都不是')):
            path = self.root / f'{k}.csv'
            path.write_text(f'key,decision\n{k},{decision}\n', encoding='utf-8-sig')
            inputs.append(path)
            rows.append({'key': str(k), 'role': 'candidate', 'date': '2025-03-01'})
        apply_feedback(rows, inputs)
        self.assertEqual(rows[2]['label'], 'B')
        self.assertEqual(rows[3]['role'], 'candidate')
        self.assertEqual(rows[4]['role'], 'rejected')
        with self.assertRaises(ValueError):
            apply_feedback(rows, [inputs[1], inputs[1]])

    def test_batched_queries_do_not_change_predictions(self):
        rng = np.random.default_rng(12)
        y = np.array([0, 1] * 30 + [-1] * 515)
        whole = rng.normal(size=(len(y), 12))
        whole /= np.linalg.norm(whole, axis=1, keepdims=True)
        data = y, np.arange(len(y)), whole, whole, np.ones(len(y)), np.zeros(len(y), bool)
        tr = np.arange(60)
        te = np.arange(60, len(y))
        combined = predict(data, tr, te)
        pieces = [predict(data, tr, block) for block in np.array_split(te, 5)]
        for i in (0, 1):
            np.testing.assert_array_equal(combined[i], np.concatenate([piece[i] for piece in pieces]))

    def test_empty_manifest_does_not_replace_input(self):
        path = self.root / 'feedback-template.csv'
        with path.open('w', newline='') as f:
            csv.writer(f).writerow(['path', 'date', 'label', 'role'])
        before = path.read_bytes()
        with self.assertRaisesRegex(ValueError, '输入清单'):
            run(path, self.root, self.root, None)
        self.assertEqual(path.read_bytes(), before)


if __name__ == '__main__':
    unittest.main()
