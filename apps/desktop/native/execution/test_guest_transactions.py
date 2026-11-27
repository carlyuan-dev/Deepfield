import base64
import hashlib
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('guest_transactions', Path(__file__).with_name('guest-supervisor.py'))
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)


class WorkspaceTransactionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.work = self.root / 'workspace'
        self.work.mkdir()
        self.work_patch = patch.object(guest, 'WORK', self.work)
        self.work_patch.start()
        self.private_patch = patch.object(guest, 'TRANSACTIONS', self.root / 'transactions', create=True)
        self.private_patch.start()
        (self.work / 'a.txt').write_text('old A')
        (self.work / 'b.txt').write_text('old B')
        (self.work / 'a.txt').chmod(0o750)

    def tearDown(self):
        guest.baseline_links = {}
        self.private_patch.stop()
        self.work_patch.stop()
        self.tmp.cleanup()

    def proposal(self):
        before = guest.workspace_checkpoint(3)
        entries = []
        for row in before['entries']:
            row = dict(row)
            if row['kind'] == 'file':
                data = ('new ' + row['path']).encode()
                row.update(contentBase64=base64.b64encode(data).decode(), bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
            entries.append(row)
        return before, dict(expectedRevision=3, expectedDigest=before['digest'], entries=entries)

    def test_integration_updates_target_and_preserves_baseline_links(self):
        (self.work / 'alias').symlink_to('a.txt')
        guest.baseline_links = {'alias': 'a.txt'}
        before, request = self.proposal()
        result = guest.integrate_workspace(request, 3)
        self.assertEqual(result['outcome'], 'committed')
        self.assertEqual(os.readlink(self.work / 'alias'), 'a.txt')
        self.assertEqual((self.work / 'alias').read_text(), 'new a.txt')
        before = guest.workspace_checkpoint(4)
        entries = [dict(row, target='b.txt') if row['kind'] == 'symlink' else row for row in before['entries']]
        with self.assertRaisesRegex(ValueError, 'unsafe_workspace_entry'):
            guest.integrate_workspace(dict(expectedRevision=4, expectedDigest=before['digest'], entries=entries), 4)
        self.assertEqual(guest.workspace_checkpoint(4), before)

    def test_checkpoint_is_an_exact_independent_image_including_modes_and_empty_directories(self):
        (self.work / 'empty').mkdir()
        value = guest.workspace_checkpoint(3)
        (self.work / 'a.txt').write_text('later parent edit')
        row = next(x for x in value['entries'] if x['path'] == 'a.txt')
        self.assertEqual(base64.b64decode(row['contentBase64']), b'old A')
        self.assertEqual(row['mode'], 0o750)
        self.assertIn('empty', [x['path'] for x in value['entries'] if x['kind'] == 'directory'])

    def test_initial_tree_restores_empty_directory_and_executable_mode(self):
        (self.work / 'empty').mkdir(mode=0o750)
        checkpoint = guest.workspace_checkpoint(3)
        (self.work / 'empty').rmdir()
        (self.work / 'a.txt').chmod(0o644)
        guest.import_workspace_tree(checkpoint)
        self.assertEqual(guest.workspace_checkpoint(3), checkpoint)

    def test_commit_replaces_all_files_and_preserves_modes(self):
        before, request = self.proposal()
        result = guest.integrate_workspace(request, 3)
        self.assertEqual(result['outcome'], 'committed')
        self.assertEqual(result['revision'], 4)
        self.assertEqual((self.work / 'a.txt').read_text(), 'new a.txt')
        self.assertEqual((self.work / 'b.txt').read_text(), 'new b.txt')
        self.assertEqual((self.work / 'a.txt').stat().st_mode & 0o777, 0o750)

    def test_conflict_and_dependency_change_reject_the_entire_batch(self):
        before, request = self.proposal()
        with self.assertRaisesRegex(ValueError, 'version_conflict'):
            guest.integrate_workspace(request, 4)
        data = b'new-dependency==1.0'
        request['entries'].append(dict(path='requirements.txt', kind='file', mode=0o600, bytes=len(data), sha256=hashlib.sha256(data).hexdigest(), contentBase64=base64.b64encode(data).decode()))
        with self.assertRaisesRegex(ValueError, 'dependency_manifest_changed'):
            guest.integrate_workspace(request, 3)
        self.assertEqual(guest.workspace_checkpoint(3), before)

    def test_mid_commit_failure_restores_every_byte_and_permission_before_returning(self):
        before, request = self.proposal()
        original = os.replace
        injected = False
        def fault(source, destination, *args, **kwargs):
            nonlocal injected
            if Path(destination) == self.work / 'b.txt' and not injected:
                injected = True
                raise OSError('disk failed while committing second file')
            return original(source, destination, *args, **kwargs)
        with patch.object(guest.os, 'replace', side_effect=fault):
            result = guest.integrate_workspace(request, 3)
        self.assertTrue(injected)
        self.assertEqual(result['outcome'], 'rolled_back')
        self.assertEqual(guest.workspace_checkpoint(3), before)

    def test_failed_rollback_never_returns_a_usable_result(self):
        _, request = self.proposal()
        original = os.replace
        def fault(source, destination, *args, **kwargs):
            if Path(destination) == self.work / 'b.txt':
                raise OSError('persistent filesystem failure')
            return original(source, destination, *args, **kwargs)
        with patch.object(guest.os, 'replace', side_effect=fault):
            with self.assertRaisesRegex(RuntimeError, 'integration_unconfirmed'):
                guest.integrate_workspace(request, 3)


if __name__ == '__main__':
    unittest.main()
