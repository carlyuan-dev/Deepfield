import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('guest_paging', Path(__file__).with_name('guest-supervisor.py'))
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)


class PagingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.work = patch.object(guest, 'WORK', self.root)
        self.work.start()

    def tearDown(self):
        self.work.stop()
        self.tmp.cleanup()

    def test_long_unicode_line_can_be_read_to_completion_without_losing_bytes(self):
        data = ('\u20ac' * 700000 + '\nlast line').encode()
        (self.root / 'large.txt').write_bytes(data)
        cursor, pieces = None, []
        while True:
            page = guest.read_page('large.txt', {'cursor': cursor} if cursor else {})
            self.assertEqual(page['version'], hashlib.sha256(data).hexdigest())
            self.assertLessEqual(len(page['text'].encode()), 50 * 1024)
            self.assertTrue(page['text'])
            self.assertEqual(page['startByte'], sum(map(len, pieces)))
            pieces.append(page['text'].encode())
            if page['eof']:
                break
            self.assertTrue(page['fragment'])
            cursor = page['nextCursor']
        self.assertEqual(b''.join(pieces), data)

    def test_line_budget_version_change_and_binary_metadata(self):
        data = b'x\n' * 2500
        path = self.root / 'lines'
        path.write_bytes(data)
        page = guest.read_page('lines', {})
        self.assertEqual(page['text'].count('\n'), 2000)
        self.assertEqual(page['endLine'], 2000)
        path.write_bytes(data[:-1] + b'Z')
        with self.assertRaisesRegex(ValueError, 'version_conflict'):
            guest.read_page('lines', {'cursor': page['nextCursor']})
        (self.root / 'binary').write_bytes(b'a' * 100000 + b'\0')
        binary = guest.read_page('binary', {})
        self.assertEqual(binary['kind'], 'binary')
        self.assertNotIn('text', binary)
        with self.assertRaisesRegex(ValueError, 'invalid_cursor'):
            guest.read_page('binary', {'cursor': page['nextCursor']})

    def test_search_continues_within_a_large_file_and_reports_hash_io_separately(self):
        data = b'x' * (4 * 1024 * 1024 - 2) + b'needle\nneedle\nneedle\n'
        (self.root / 'large').write_bytes(data)
        first = guest.search_page('large', 'needle', {'limit': 1})
        self.assertFalse(first['complete'])
        self.assertEqual(first['matches'], [])
        self.assertLessEqual(first['scannedBytes'], 4 * 1024 * 1024)
        self.assertEqual(first['hashedBytes'], len(data))
        seen, cursor = [], first['nextCursor']
        while cursor:
            page = guest.search_page('large', 'needle', {'cursor': cursor, 'limit': 1})
            seen += [row['byteOffset'] for row in page['matches']]
            cursor = page.get('nextCursor')
        self.assertEqual(seen, [len(data) - 21, len(data) - 14, len(data) - 7])

    def test_listing_pages_and_search_skips_are_explicit(self):
        for i in range(205):
            (self.root / str(i).zfill(3)).write_bytes(b'\0' if i == 0 else b'needle')
        page = guest.list_page('.', {})
        self.assertEqual(len(page['entries']), 200)
        tail = guest.list_page('.', {'cursor': page['nextCursor']})
        self.assertEqual(len(tail['entries']), 5)
        self.assertTrue(tail['complete'])
        (self.root / 'new').write_bytes(b'')
        with self.assertRaisesRegex(ValueError, 'version_conflict'):
            guest.list_page('.', {'cursor': page['nextCursor']})
        found = guest.search_page('.', 'needle', {'limit': 200})
        self.assertFalse(found['complete'])
        self.assertTrue(any(row['reason'] == 'binary' for row in found['uncovered']))
        self.assertLessEqual(found['scannedFiles'], 200)

    def test_utf8_overlap_preserves_split_matches_without_duplicate_completed_matches(self):
        for remaining in (97, 100):
            with self.subTest(remaining=remaining):
                for index in range(4):
                    (self.root / str(index)).write_bytes(b'a' * (1024 * 1024 - (remaining if index == 3 else 0)))
                (self.root / 'z').write_bytes(('a' * 96 + '😀' + 'z' * 100).encode())
                first = guest.search_page('.', '😀', {})
                self.assertFalse(first['complete'])
                self.assertEqual([row['byteOffset'] for row in first['matches']], [96] if remaining == 100 else [])
                second = guest.search_page('.', '😀', {'cursor': first['nextCursor']})
                self.assertTrue(second['complete'])
                self.assertEqual([(row['path'], row['byteOffset']) for row in first['matches'] + second['matches']], [('z', 96)])


if __name__ == '__main__':
    unittest.main()
