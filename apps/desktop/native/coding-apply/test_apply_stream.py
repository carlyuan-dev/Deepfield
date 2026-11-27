"""Real Native Apply protocol tests; set DEEPFIELD_NATIVE_APPLY_TEST_HELPER."""
import base64
import hashlib
import json
import os
from pathlib import Path
import selectors
import subprocess
import tempfile
import unittest
import uuid

HELPER = os.environ.get('DEEPFIELD_NATIVE_APPLY_TEST_HELPER', '/private/tmp/deepfield-coding-apply-stream-helper-testing')
sha = lambda value: hashlib.sha256(value).hexdigest()


@unittest.skipUnless(Path(HELPER).is_file(), 'build the Native testing helper first')
class NativeApplyStreamTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='native-apply-stream-')
        self.root = Path(self.tmp.name).resolve()
        self.source, self.store = self.root / 'source', self.root / 'private'
        self.source.mkdir(mode=0o700)
        self.store.mkdir(mode=0o700)
        self.before = b'before\n' * 200000
        self.after = (b'a' * (256 * 1024 - 1) + '\u20ac\n'.encode()) * 5
        (self.source / 'script.txt').write_bytes(self.before)
        (self.source / 'script.txt').chmod(0o750)
        info = self.source.stat()
        self.request = dict(version=2, action='apply', operationId=str(uuid.uuid4()), fingerprint='a' * 64, revision='b' * 64,
            sourcePath=str(self.source), sourceDevice=info.st_dev, sourceInode=info.st_ino, storagePath=str(self.store),
            changes=[dict(path='script.txt', kind='modified', beforeHash=sha(self.before), afterHash=sha(self.after),
                beforeBytes=len(self.before), afterBytes=len(self.after), mode=0o750, afterMode=0o740)])
        self.processes = []

    def tearDown(self):
        for process in self.processes:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)
            process.stdin.close()
            process.stdout.close()
            process.stderr.close()
        self.tmp.cleanup()

    def start(self, request=None):
        process = subprocess.Popen([HELPER], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        self.processes.append(process)
        self.send(process, self.request if request is None else request)
        return process

    def send(self, process, frame):
        data = memoryview(json.dumps(frame, separators=(',', ':')).encode() + b'\n')
        while data:
            data = data[process.stdin.write(data):]

    def next(self, process):
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            self.assertTrue(selector.select(10), 'helper output timeout')
        line = process.stdout.readline()
        self.assertTrue(line, 'helper exited before result')
        return json.loads(line)

    def result(self, process):
        while True:
            event = self.next(process)
            if event.get('kind') == 'result' or 'error' in event and 'kind' not in event:
                return event

    def stream(self, process, value=None):
        value = self.after if value is None else value
        self.assertEqual(self.next(process), dict(kind='streamReady'))
        for offset in range(0, len(value), 256 * 1024):
            chunk = value[offset:offset + 256 * 1024]
            self.send(process, dict(kind='content', index=0, offset=offset, data=base64.b64encode(chunk).decode()))
            self.assertEqual(self.next(process), dict(kind='streamAck', index=0, offset=offset + len(chunk)))
        self.send(process, dict(kind='contentEnd', index=0))
        self.assertEqual(self.next(process), dict(kind='streamFile', index=0, bytes=len(value)))
        self.send(process, dict(kind='contentComplete'))

    def test_large_text_preserves_bytes_candidate_mode_and_small_recovery_metadata(self):
        process = self.start()
        self.stream(process)
        result = self.result(process)
        self.assertEqual(result['status'], 'applied')
        self.assertEqual((self.source / 'script.txt').read_bytes(), self.after)
        self.assertEqual((self.source / 'script.txt').stat().st_mode & 0o777, 0o740)
        self.assertEqual((self.store / result['files'][0]['baselineBackup']).read_bytes(), self.before)
        journal = next(self.store.glob('op-*.json')).read_bytes()
        self.assertLess(len(journal), 32768)
        self.assertNotIn(b'afterBase64', journal)

    def test_invalid_or_truncated_stream_never_writes_the_original(self):
        for failure in ('utf8', 'nul', 'offset', 'boolean', 'eof', 'hash'):
            with self.subTest(failure=failure):
                request = dict(self.request, operationId=str(uuid.uuid4()))
                process = self.start(request)
                self.assertEqual(self.next(process), dict(kind='streamReady'))
                if failure == 'eof':
                    process.stdin.close()
                elif failure == 'hash':
                    for offset in range(0, len(self.after), 256 * 1024):
                        value = b'x' * min(256 * 1024, len(self.after) - offset)
                        self.send(process, dict(kind='content', index=0, offset=offset, data=base64.b64encode(value).decode()))
                        self.assertEqual(self.next(process)['kind'], 'streamAck')
                    self.send(process, dict(kind='contentEnd', index=0))
                else:
                    value = b'\xff' if failure == 'utf8' else b'\0' if failure == 'nul' else b'x'
                    self.send(process, dict(kind='content', index=False if failure == 'boolean' else 0, offset=1 if failure == 'offset' else 0,
                        data=base64.b64encode(value).decode()))
                    event = self.next(process)
                    self.assertEqual(event['status'], 'conflict')
                if failure in ('eof', 'hash'):
                    self.assertEqual(self.result(process)['status'], 'conflict')
                self.assertEqual((self.source / 'script.txt').read_bytes(), self.before)
                self.assertEqual((self.source / 'script.txt').stat().st_mode & 0o777, 0o750)
                process.wait(timeout=5)

    def test_missing_later_file_does_not_commit_an_earlier_verified_file(self):
        added = dict(path='later.txt', kind='added', beforeHash=None, afterHash=sha(b'later'), beforeBytes=0,
            afterBytes=5, mode=0o644, afterMode=0o644)
        process = self.start(dict(self.request, changes=self.request['changes'] + [added]))
        self.stream(process)  # contentComplete arrives before the required file at index 1
        self.assertEqual(self.result(process)['status'], 'conflict')
        self.assertEqual((self.source / 'script.txt').read_bytes(), self.before)
        self.assertFalse((self.source / 'later.txt').exists())

    def test_source_conflict_is_preserved_after_all_content_was_received(self):
        changed = b'user edit' + self.before[9:]
        (self.source / 'script.txt').write_bytes(changed)
        process = self.start()
        self.stream(process)
        self.assertEqual(self.result(process)['status'], 'conflict')
        self.assertEqual((self.source / 'script.txt').read_bytes(), changed)

    def test_interrupted_commit_is_inspected_from_v1_without_replaying_large_content(self):
        process = self.start(dict(self.request, testPause=dict(phase='after_commit', index=0)))
        self.stream(process)
        while True:
            event = self.next(process)
            if event.get('phase') == 'after_commit':
                break
        process.kill()
        process.wait(timeout=5)
        inspect = {key: value for key, value in self.request.items() if key != 'changes'}
        inspect.update(version=1, action='inspect')
        result = self.result(self.start(inspect))
        self.assertEqual(result['status'], 'applied')
        self.assertEqual((self.source / 'script.txt').read_bytes(), self.after)
        self.assertEqual((self.store / result['files'][0]['backup']).read_bytes(), self.before)

    def test_v1_inline_requests_and_receipts_remain_readable(self):
        before, after = b'old small\n', b'new small\n'
        (self.source / 'script.txt').write_bytes(before)
        change = dict(self.request['changes'][0], beforeHash=sha(before), afterHash=sha(after), beforeBytes=len(before), afterBase64=base64.b64encode(after).decode())
        change.pop('afterBytes')
        change.pop('afterMode')
        request = dict(self.request, version=1, changes=[change])
        result = self.result(self.start(request))
        self.assertEqual(result['status'], 'applied')
        self.assertEqual((self.source / 'script.txt').read_bytes(), after)
        self.assertEqual((self.source / 'script.txt').stat().st_mode & 0o777, 0o750)
        inspect = {key: value for key, value in request.items() if key != 'changes'}
        inspect['action'] = 'inspect'
        self.assertEqual(self.result(self.start(inspect))['status'], 'applied')


    def test_distinct_data_groups_share_active_coordination_and_cannot_bypass_unknown_recovery(self):
        coordination, other = self.root / 'coordination', self.root / 'other-group'
        coordination.mkdir(mode=0o700)
        other.mkdir(mode=0o700)
        request = dict(self.request, coordinationPath=str(coordination), testPause=dict(phase='before_commit', index=0))
        first = self.start(request)
        self.stream(first)
        while self.next(first).get('phase') != 'before_commit':
            pass
        second_request = dict(self.request, operationId=str(uuid.uuid4()), storagePath=str(other), coordinationPath=str(coordination))
        blocked = self.start(second_request)
        self.assertEqual(self.result(blocked)['error'], 'source_busy')
        blocked.wait(timeout=5)
        first.kill()
        first.wait(timeout=5)
        active = json.loads((coordination / 'active.json').read_text())
        self.assertEqual(active['operationId'], request['operationId'])
        self.assertEqual(active['storagePath'], str(self.store))
        self.assertFalse((self.store / 'active.json').exists())
        unknown = self.start(second_request)
        self.assertEqual(self.result(unknown)['error'], 'recovery_required')
        unknown.wait(timeout=5)
        inspect = {key: value for key, value in request.items() if key not in ('changes', 'testPause')}
        inspect.update(version=1, action='inspect')
        recovered = self.start(inspect)
        self.assertEqual(self.result(recovered)['status'], 'conflict')
        recovered.wait(timeout=5)
        self.assertFalse((coordination / 'active.json').exists())
        second = self.start(second_request)
        self.stream(second)
        self.assertEqual(self.result(second)['status'], 'applied')
        self.assertEqual((self.source / 'script.txt').read_bytes(), self.after)
        self.assertTrue(list(other.glob('op-*.json')))
        self.assertFalse((coordination / 'active.json').exists())


if __name__ == '__main__':
    unittest.main()
