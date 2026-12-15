import unittest
import tempfile
from pathlib import Path

import numpy as np

from album_plan import feedback_rows, reconcile
from recognition import reject_unfamiliar


class PlanTests(unittest.TestCase):
    def test_missing_is_not_empty(self):
        choices = {x: 'A' for x in 'abcdefg'}
        choices.update(h='都不是', i='', j='未知')
        snapshot = {'a': ['A'], 'b': [], 'c': ['A', 'B'], 'd': ['B'],
                    'e': False, 'f': ['bad'], 'h': [], 'i': [], 'j': []}
        rows, counts = reconcile(choices, snapshot, ['A', 'B'])
        self.assertEqual([x['key'] for x in rows if x['status'] == '待加入'], ['b'])
        self.assertEqual(counts, {'已在目标相册': 1, '同时在两册': 1, '只在另一册': 1,
                                  '待加入': 1, '归属待核': 3, '明确排除': 1, '未知': 2})

    def test_explicit_only(self):
        with tempfile.TemporaryDirectory() as folder:
            csv = Path(folder) / 'labels.csv'
            csv.write_text('key,decision\n' + 'a'*64 + ',A\n', encoding='utf8')
            self.assertEqual(feedback_rows([csv], ['A', 'B']), {'a'*64: 'A'})
            with self.assertRaises(ValueError):
                feedback_rows([csv, csv], ['A', 'B'])
            with self.assertRaises(ValueError):
                feedback_rows([csv], ['A', '=other'])
            csv.write_text('key,decision\n' + 'a'*64 + ',C\n', encoding='utf8')
            with self.assertRaises(ValueError):
                feedback_rows([csv], ['A', 'B'])

    def test_only_explicit_negatives_and_never_promote(self):
        y = np.array([0, 1] * 8 + [-1] * 4)
        x = np.eye(3)[np.where(y >= 0, y, 2)]
        x[18] = [1, 0, 0]
        data = y, np.arange(20), x, x, np.ones(20), np.zeros(20, bool)
        tr, q, pred = np.arange(16), np.array([17, 18, 19]), np.array([0, 0, -1])
        self.assertFalse(reject_unfamiliar(data, tr, np.array([], int), q, pred).any())
        self.assertEqual(reject_unfamiliar(data, tr, np.array([16]), q, pred).tolist(), [True, False, False])
        with self.assertRaises(ValueError):
            reject_unfamiliar(data, tr, np.array([17]), q, pred)
        with self.assertRaises(ValueError):
            reject_unfamiliar(data, tr, np.array([1]), q, pred)


if __name__ == '__main__':
    unittest.main()
