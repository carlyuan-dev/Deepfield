"""Final delivery preserves source while excluding only newly-created links."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('guest_delivery', Path(__file__).with_name('guest-supervisor.py'))
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)


class FinalDeliveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.work = self.root / 'work'
        self.work.mkdir()
        (self.work / 'source.py').write_text('before')
        (self.work / 'tree').mkdir()
        (self.work / 'link').symlink_to('source.py')
        self.patches = [patch.object(guest, 'WORK', self.work), patch.object(guest, 'OBJECTS', self.root / 'objects'),
                        patch.object(guest, 'baseline_links', {'link': 'source.py'})]
        for item in self.patches:
            item.start()
        self.baseline = guest.workspace_checkpoint(0, contents=False)
        self.initial = patch.object(guest, 'baseline_entries', self.baseline['entries'], create=True)
        self.initial.start()

    def tearDown(self):
        self.initial.stop()
        for item in reversed(self.patches):
            item.stop()
        self.tmp.cleanup()

    def test_new_absolute_and_dangling_links_do_not_block_source_or_read_targets(self):
        (self.work / 'source.py').write_text('after')
        (self.work / 'new.py').write_text('new source')
        (self.work / 'output').symlink_to('/private/secret-that-must-not-be-read')
        (self.work / 'dangling').symlink_to('missing')
        with self.assertRaisesRegex(ValueError, 'unsafe_workspace_entry'):
            guest.workspace_checkpoint(1, contents=False)
        tree, receipt = guest.final_delivery_checkpoint(1, 'close-fixture')
        self.assertEqual({r['path'] for r in tree['entries']}, {'source.py', 'new.py', 'tree', 'link'})
        self.assertEqual({r['path'] for r in receipt['entries'] if r['kind'] == 'symlink'}, {'output', 'dangling', 'link'})
        self.assertEqual(receipt['projectionDigest'], tree['digest'])
        self.assertEqual(receipt['baselineDigest'], self.baseline['digest'])
        self.assertEqual(receipt['operationId'], 'close-fixture')
        self.assertEqual((self.work / 'output').readlink().as_posix(), '/private/secret-that-must-not-be-read')

    def test_baseline_file_directory_and_link_cannot_be_hidden_as_new_links(self):
        for path in ['source.py', 'tree', 'link']:
            with self.subTest(path=path):
                target = self.work / path
                if target.is_dir() and not target.is_symlink():
                    target.rmdir()
                else:
                    target.unlink()
                target.symlink_to('/outside')
                with self.assertRaisesRegex(ValueError, 'unsafe_workspace_entry'):
                    guest.final_delivery_checkpoint(1, 'close')
                target.unlink()
                if path == 'source.py':
                    target.write_text('before')
                elif path == 'tree':
                    target.mkdir()
                else:
                    target.symlink_to('source.py')

    def test_excluded_links_still_consume_entry_and_manifest_budgets(self):
        (self.work / 'output').symlink_to('/outside')
        with patch.object(guest, 'MAX_ENTRIES', 3):
            with self.assertRaisesRegex(ValueError, 'unsafe_workspace_entry'):
                guest.final_delivery_checkpoint(1, 'close')
        with patch.object(guest, 'MAX_MANIFEST', 10), patch.object(guest, 'cache_workspace_file') as read:
            with self.assertRaisesRegex(ValueError, 'manifest_limit'):
                guest.final_delivery_checkpoint(1, 'close')
            read.assert_not_called()
        with patch.object(guest, 'MAX_BYTES', 1):
            with self.assertRaisesRegex(ValueError, 'workspace_limit'):
                guest.final_delivery_checkpoint(1, 'close')


if __name__ == '__main__':
    unittest.main()
