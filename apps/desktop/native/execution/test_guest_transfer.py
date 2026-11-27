import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('guest_transfer', Path(__file__).with_name('guest-supervisor.py'))
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


class WorkspaceTransferTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.work = self.root / 'workspace'
        self.work_patch = patch.object(guest, 'WORK', self.work)
        self.work_patch.start()
        self.identity_patch = patch.object(guest, 'identity', dict(runId='run', generation='generation'))
        self.identity_patch.start()
        self.data = bytes(range(256)) * 2300
        self.entries = [dict(path='bin', kind='directory', mode=0o750, bytes=0),
                        dict(path='bin/tool', kind='file', mode=0o751, bytes=len(self.data), sha256=hashlib.sha256(self.data).hexdigest()),
                        dict(path='empty', kind='directory', mode=0o700, bytes=0)]

    def tearDown(self):
        guest.baseline_links = {}
        self.identity_patch.stop()
        self.work_patch.stop()
        self.tmp.cleanup()

    def frames(self):
        rows = [[e['path'], e['kind'], e['mode'], e['bytes'], e.get('target') if e['kind'] == 'symlink' else e.get('sha256')] for e in self.entries]
        digest = hashlib.sha256(compact(['workspace-v2', rows])).hexdigest()
        frames = [dict(kind='workspaceBegin', revision=0, digest=digest, entryCount=len(self.entries), totalBytes=len(self.data), manifestBytes=len(compact(self.entries))),
                  dict(kind='workspaceManifest', offset=0, entries=self.entries), dict(kind='workspaceManifestEnd')]
        for offset in range(0, len(self.data), 256 * 1024):
            frames.append(dict(kind='workspaceChunk', index=1, offset=offset, data=base64.b64encode(self.data[offset:offset + 256 * 1024]).decode()))
        frames.extend([dict(kind='workspaceFileEnd', index=1), dict(kind='workspaceEnd')])
        return [dict(version=2, runId='run', generation='generation', transferId='transfer', **f) for f in frames]

    def receive(self, frames):
        stream = io.BytesIO(b''.join(compact(f) + b'\n' for f in frames))
        output = io.StringIO()
        with redirect_stdout(output):
            result = guest.receive_workspace(stream)
        return result, [json.loads(line) for line in output.getvalue().splitlines()]

    def test_binary_directories_permissions_and_acknowledgements_are_complete(self):
        result, events = self.receive(self.frames())
        self.assertEqual((self.work / 'bin/tool').read_bytes(), self.data)
        self.assertTrue((self.work / 'empty').is_dir())
        self.assertEqual((self.work / 'bin/tool').stat().st_mode & 0o777, 0o751)
        self.assertEqual((self.work / 'bin').stat().st_mode & 0o777, 0o750)
        self.assertEqual(result['digest'], self.frames()[0]['digest'])
        self.assertEqual([f['offset'] for f in events if f.get('step') == 'chunk'], [256 * 1024, 512 * 1024, len(self.data)])
        self.assertEqual(events[-1]['kind'], 'workspaceAccepted')
        self.assertTrue(all(e['runId'] == 'run' and e['generation'] == 'generation' for e in events))

    def test_preserves_links_and_rejects_retargeted_or_missing_baseline(self):
        self.entries.append(dict(path='link', kind='symlink', mode=0o777, bytes=0, target='bin/tool'))
        self.entries.append(dict(path='tree', kind='symlink', mode=0o777, bytes=0, target='bin'))
        self.receive(self.frames())
        self.assertEqual(os.readlink(self.work / 'link'), 'bin/tool')
        self.assertEqual((self.work / 'tree/tool').read_bytes(), self.data)
        self.assertEqual(len([r for r in guest.workspace_checkpoint(0)['entries'] if r['kind'] == 'file']), 1)
        (self.work / 'link').unlink()
        (self.work / 'link').symlink_to('empty')
        with self.assertRaisesRegex(ValueError, 'unsafe_workspace_entry'):
            guest.scan_workspace()
        (self.work / 'link').unlink()
        with self.assertRaisesRegex(ValueError, 'unsafe_workspace_entry'):
            guest.scan_workspace()

    def test_directory_cycles_are_rejected_before_workspace_publication(self):
        for links in [[('bin/back', '.')], [('bin/to-empty', '../empty'), ('empty/to-bin', '../bin')]]:
            with self.subTest(links=links):
                original = self.entries[:]
                self.entries.extend(dict(path=p, target=t, kind='symlink', mode=0o777, bytes=0) for p, t in links)
                with self.assertRaises(ValueError):
                    self.receive(self.frames())
                self.assertFalse(self.work.exists())
                self.entries = original

    def test_wrong_hash_rejects_without_publishing_workspace(self):
        frames = self.frames()
        frames[3]['data'] = base64.b64encode(b'x' * (256 * 1024)).decode()
        with self.assertRaisesRegex(ValueError, 'workspace_file_digest'):
            self.receive(frames)
        self.assertFalse(self.work.exists())
        self.assertEqual(list(self.root.iterdir()), [])

    def test_eof_rejects_without_publishing_workspace(self):
        with self.assertRaisesRegex(EOFError, 'workspace_transfer_eof'):
            self.receive(self.frames()[:-1])
        self.assertFalse(self.work.exists())
        self.assertEqual(list(self.root.iterdir()), [])

    def test_wrong_identity_or_offset_cannot_publish(self):
        for field, value in [('generation', 'stale'), ('offset', 1)]:
            with self.subTest(field=field):
                frames = self.frames()
                frames[3][field] = value
                with self.assertRaises(ValueError):
                    self.receive(frames)
                self.assertFalse(self.work.exists())
                self.assertEqual(list(self.root.iterdir()), [])

    def test_unsafe_manifest_never_requests_content(self):
        self.entries[2]['path'] = 'BIN'
        output = io.StringIO()
        with redirect_stdout(output), self.assertRaisesRegex(ValueError, 'unsafe_workspace_entry'):
            guest.receive_workspace(io.BytesIO(b''.join(compact(f) + b'\n' for f in self.frames())))
        self.assertNotIn('workspaceNeed', output.getvalue())
        self.assertFalse(self.work.exists())


class StreamedCheckpointTests(unittest.TestCase):
    frames = WorkspaceTransferTests.frames
    receive = WorkspaceTransferTests.receive
    def setUp(self):
        WorkspaceTransferTests.setUp(self)
        self.objects = patch.object(guest, 'OBJECTS', self.root / 'objects')
        self.transactions = patch.object(guest, 'TRANSACTIONS', self.root / 'transactions')
        self.objects.start()
        self.transactions.start()
        self.receive(self.frames())

    def tearDown(self):
        self.transactions.stop()
        self.objects.stop()
        WorkspaceTransferTests.tearDown(self)

    def test_metadata_checkpoint_is_independent_without_inline_file_bodies(self):
        before = guest.workspace_checkpoint(0, contents=False)
        file = next(row for row in before['entries'] if row['kind'] == 'file')
        self.assertNotIn('contentBase64', file)
        self.assertEqual(file['sha256'], hashlib.sha256(self.data).hexdigest())
        self.assertEqual(file['mode'], 0o751)
        (self.work / 'bin/tool').write_bytes(b'changed later')
        self.assertEqual(guest.verified_object(file).read_bytes(), self.data)
        self.assertIn('empty', [row['path'] for row in before['entries']])

    def integrate(self, before):
        frames = [dict(frame, operationId='integration') for frame in self.frames()]
        with redirect_stdout(io.StringIO()):
            return guest.integrate_streamed_workspace(io.BytesIO(b''.join(compact(frame) + b'\n' for frame in frames)),
                dict(expectedRevision=0, expectedDigest=before['digest'], operationId='integration'), 0)

    def test_streamed_integration_preserves_modes_and_can_rollback_after_commit_failure(self):
        before = guest.workspace_checkpoint(0, contents=False)
        original = self.data
        self.data = b'new bytes' + self.data[9:]
        self.entries[1].update(bytes=len(self.data), sha256=hashlib.sha256(self.data).hexdigest())
        replace = os.replace
        faulted = False
        def fail(source, destination, *args, **kwargs):
            nonlocal faulted
            if Path(destination) == self.work / 'bin/tool' and not faulted:
                faulted = True
                raise OSError('injected install failure')
            return replace(source, destination, *args, **kwargs)
        with patch.object(guest.os, 'replace', side_effect=fail):
            result = self.integrate(before)
        self.assertEqual(result['outcome'], 'rolled_back')
        self.assertEqual((self.work / 'bin/tool').read_bytes(), original)
        self.assertEqual(guest.workspace_checkpoint(0, contents=False), before)
        # Cached complete content is reused after failure; no file body is needed.
        frames = [dict(frame, operationId='integration') for frame in self.frames() if frame['kind'] not in ('workspaceChunk', 'workspaceFileEnd')]
        with redirect_stdout(io.StringIO()):
            result = guest.integrate_streamed_workspace(io.BytesIO(b''.join(compact(frame) + b'\n' for frame in frames)),
                dict(expectedRevision=0, expectedDigest=before['digest'], operationId='integration'), 0)
        self.assertEqual(result['outcome'], 'committed')
        self.assertEqual((self.work / 'bin/tool').read_bytes(), self.data)
        self.assertEqual((self.work / 'bin/tool').stat().st_mode & 0o777, 0o751)

    def test_insufficient_guest_blocks_rejects_before_workspace_changes(self):
        before = guest.workspace_checkpoint(0, contents=False)
        with patch.object(guest.os, 'statvfs', return_value=SimpleNamespace(f_bavail=0, f_frsize=4096, f_favail=0)):
            with self.assertRaisesRegex(ValueError, 'workspace_guest_space'):
                self.integrate(before)
        self.assertEqual(guest.workspace_checkpoint(0, contents=False), before)


class WorkspaceExportTests(unittest.TestCase):
    def capture(self, action):
        output = io.StringIO()
        with redirect_stdout(output):
            action()
        return [json.loads(line) for line in output.getvalue().splitlines()]

    def test_empty_v2_export_has_a_complete_empty_manifest(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(guest, 'WORK', Path(directory)):
            events = self.capture(lambda: guest.export_workspace(paged=True))
        self.assertEqual(events, [dict(kind='manifestBegin', protocol=2, count=0, totalBytes=0, manifestBytes=2),
                                  dict(kind='manifestEnd'), dict(kind='exportEnd')])

    def test_manifest_pages_bound_both_rows_and_serialized_bytes(self):
        # Valid metadata can have deep paths close to the 4096-character bound.
        # Exercise metadata paging without filesystem-specific path length caps.
        prefix = ('路径📦' * 20 + '/') * 12
        files = [dict(path=prefix + str(i), type='file', bytes=0, sha256=hashlib.sha256(b'').hexdigest()) for i in range(513)]
        events = self.capture(lambda: guest.emit_export_manifest(files, paged=True))
        self.assertEqual(events[0], dict(kind='manifestBegin', protocol=2, count=513, totalBytes=0, manifestBytes=len(compact(files))))
        pages = events[1:-1]
        self.assertGreater(len(pages), 2)
        received = []
        for page in pages:
            self.assertEqual(page['kind'], 'manifestPage')
            self.assertEqual(page['offset'], len(received))
            self.assertLessEqual(len(page['files']), 256)
            self.assertLessEqual(len(compact(page['files'])), 512 * 1024)
            self.assertLessEqual(len(json.dumps(page['files'], separators=(',', ':')).encode()), 512 * 1024)
            self.assertLessEqual(len(json.dumps(page, separators=(',', ':')).encode()) + 1, 1024 * 1024)
            received.extend(page['files'])
        self.assertEqual(received, files)
        self.assertEqual(events[-1], dict(kind='manifestEnd'))

    def test_binary_export_preserves_bytes_in_bounded_chunks_and_v1_manifest(self):
        data = bytes(range(256)) * 2300
        with tempfile.TemporaryDirectory() as directory, patch.object(guest, 'WORK', Path(directory)):
            (Path(directory) / 'image.bin').write_bytes(data)
            events = self.capture(lambda: guest.export_workspace(paged=True))
            legacy = self.capture(lambda: guest.export_workspace())
        self.assertEqual(events[0]['totalBytes'], len(data))
        self.assertEqual(events[1]['files'][0]['sha256'], hashlib.sha256(data).hexdigest())
        chunks = [base64.b64decode(event['data'], validate=True) for event in events if event['kind'] == 'data']
        self.assertEqual(b''.join(chunks), data)
        self.assertTrue(all(0 < len(chunk) <= 65536 for chunk in chunks))
        self.assertEqual(events[-2:], [dict(kind='fileEnd', index=0), dict(kind='exportEnd')])
        self.assertEqual(legacy[0], dict(kind='manifest', files=events[1]['files']))
        self.assertEqual(legacy[1:], events[3:])


if __name__ == '__main__':
    unittest.main()
