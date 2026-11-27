import importlib.util
from pathlib import Path
import tempfile
import unittest
import base64
import hashlib
import io
import json
from contextlib import redirect_stdout
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('guest_supervisor', Path(__file__).with_name('guest-supervisor.py'))
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)


class CommandEnvironmentTests(unittest.TestCase):
    def test_commands_receive_a_utf8_locale_without_inheriting_host_secrets(self):
        with tempfile.TemporaryDirectory() as directory:
            group = Path(directory)
            (group / 'work').mkdir()
            captured = {}

            def capture(*args, **kwargs):
                captured.update(kwargs['env'])
                raise RuntimeError('command-environment-captured')

            with patch.object(supervisor, 'CG', group), patch.object(supervisor.subprocess, 'Popen', capture), patch.dict(supervisor.os.environ, {'PRIVATE_HOST_VALUE': 'must-not-leak'}):
                with self.assertRaisesRegex(RuntimeError, 'command-environment-captured'):
                    supervisor.execute({'command': 'inspect unicode arguments'}, 1, preparing=True)
            self.assertEqual(captured['LANG'], 'C.UTF-8')
            self.assertNotIn('PRIVATE_HOST_VALUE', captured)


class ReadonlyProbeTests(unittest.TestCase):
    def test_workload_symlink_does_not_truncate_trusted_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workspace = root / 'workspace'
            workspace.mkdir()
            trusted = root / 'trusted'
            trusted.write_bytes(b'trusted supervisor remains intact')
            (workspace / '.readonly-probe').symlink_to(trusted)
            with self.assertRaises(FileExistsError):
                supervisor.probe_readonly(workspace)
            self.assertEqual(trusted.read_bytes(), b'trusted supervisor remains intact')

    def test_writable_workspace_fails_without_leaving_probe(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(RuntimeError, 'workspace_still_writable'):
                supervisor.probe_readonly(directory)
            self.assertEqual(list(Path(directory).iterdir()), [])


class InteractiveFileTests(unittest.TestCase):
    def test_streamed_checkpoint_returns_small_confirmation_after_large_manifest(self):
        # A legal paged tree can exceed the ordinary reply-frame limit.
        segment = 'segment' * 34
        parents = [dict(path='/'.join([segment] * depth), kind='directory', mode=0o755, bytes=0) for depth in range(1, 10)]
        leaves = [dict(path=(segment + '/') * 9 + str(index), kind='directory', mode=0o755, bytes=0) for index in range(4000)]
        entries = sorted(parents + leaves, key=lambda entry: entry['path'].encode())
        tree = dict(revision=0, entries=entries, digest=supervisor.tree_digest(entries))
        self.assertGreater(len(json.dumps(tree)), 8 * 1024 * 1024)
        frames = [dict(version=1, **supervisor.identity, sequence=1, operationId='checkpoint', operation='checkpoint'),
                  dict(version=1, **supervisor.identity, sequence=2, operationId='close', operation='close')]
        output = io.StringIO()
        with patch.object(supervisor, 'stop_group'), patch.object(supervisor, 'workspace_checkpoint', return_value=tree), \
             patch.object(supervisor, 'send_workspace') as transfer, redirect_stdout(output):
            supervisor.interactive(io.BytesIO(('\n'.join(map(json.dumps, frames)) + '\n').encode()), streamed=True)
        transfer.assert_called_once()
        self.assertEqual(transfer.call_args.args[1], tree)
        reply = json.loads(output.getvalue())
        self.assertEqual(reply['result'], dict(revision=0, digest=tree['digest']))
        self.assertLess(len(output.getvalue()), 1024)

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.work = patch.object(supervisor, 'WORK', self.root)
        self.work.start()
        supervisor.identity.update(runId='run-fixture', generation='generation-fixture')

    def tearDown(self):
        self.work.stop()
        self.temporary.cleanup()

    def test_read_modify_read_uses_actual_content_and_fresh_version(self):
        path = self.root / 'fixture.txt'
        path.write_text('acceptance fixture 19')
        original = supervisor.read_file('fixture.txt')
        self.assertEqual(original, {'text': 'acceptance fixture 19', 'version': hashlib.sha256(b'acceptance fixture 19').hexdigest()})
        result = supervisor.write_file('fixture.txt', base64.b64encode(b'updated fixture 23').decode(), original['version'])
        self.assertEqual(result['version'], hashlib.sha256(b'updated fixture 23').hexdigest())
        self.assertEqual(supervisor.read_file('fixture.txt')['text'], 'updated fixture 23')
        with self.assertRaisesRegex(ValueError, 'version_conflict'):
            supervisor.write_file('fixture.txt', base64.b64encode(b'overwrite').decode(), original['version'])
        self.assertEqual(path.read_text(), 'updated fixture 23')

    def test_atomic_text_replacement_preserves_existing_permissions_under_restrictive_umask(self):
        import os
        import stat
        previous = os.umask(0o077)
        try:
            for mode in [0o755, 0o750, 0o644, 0o664]:
                with self.subTest(mode=oct(mode)):
                    path = self.root / 'existing.py'
                    path.write_bytes(b'original')
                    path.chmod(mode)
                    version = supervisor.read_file('existing.py')['version']
                    supervisor.write_file('existing.py', base64.b64encode(b'replacement').decode(), version)
                    self.assertEqual(path.read_bytes(), b'replacement')
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
                    with self.assertRaisesRegex(ValueError, 'version_conflict'):
                        supervisor.write_file('existing.py', base64.b64encode(b'stale').decode(), version)
                    self.assertEqual(path.read_bytes(), b'replacement')
                    self.assertEqual(stat.S_IMODE(path.stat().st_mode), mode)
            supervisor.write_file('new.py', base64.b64encode(b'new').decode(), None)
            self.assertEqual(stat.S_IMODE((self.root / 'new.py').stat().st_mode), 0o600)
        finally:
            os.umask(previous)

    def test_atomic_text_replacement_does_not_copy_special_permission_bits(self):
        import stat
        path = self.root / 'special.py'
        path.write_bytes(b'original')
        path.chmod(0o6755)
        version = supervisor.read_file('special.py')['version']
        supervisor.write_file('special.py', base64.b64encode(b'replacement').decode(), version)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o755)

    def test_new_file_requires_null_version_and_cannot_clobber_existing_file(self):
        supervisor.write_file('src/new.py', base64.b64encode(b'print(42)').decode(), None)
        self.assertEqual((self.root / 'src/new.py').read_text(), 'print(42)')
        with self.assertRaisesRegex(ValueError, 'version_conflict'):
            supervisor.write_file('src/new.py', base64.b64encode(b'print(7)').decode(), None)
        self.assertEqual(supervisor.list_files('src'), [{'path': 'src/new.py', 'kind': 'file', 'bytes': 9}])

    def test_portable_name_collisions_are_rejected_before_creating_any_entry(self):
        (self.root / 'a.txt').write_text('original 17')
        (self.root / 'Foo').mkdir()
        (self.root / 'Foo/original.txt').write_text('nested original 29')
        (self.root / '\u00e9').mkdir()
        (self.root / '\u00e9/original.txt').write_text('unicode original 43')
        def snapshot():
            return sorted((str(path.relative_to(self.root)), 'directory' if path.is_dir() else path.read_bytes())
                          for path in self.root.rglob('*'))
        original = snapshot()
        for path in ['A.txt', 'foo/new/sub/file.txt', 'e\u0301/new/file.txt', 'A.TXT/new.txt']:
            with self.subTest(path=path):
                with self.assertRaisesRegex(ValueError, 'unsafe_workspace_entry'):
                    supervisor.write_file(path, base64.b64encode(b'new data').decode(), None)
                self.assertEqual(snapshot(), original)

    def test_links_traversal_and_oversized_content_are_rejected_without_writing(self):
        target = self.root / 'target'
        target.write_text('private fixture')
        (self.root / 'link').symlink_to(target)
        for path in ['../target', '/etc/passwd', 'link', 'a/../target']:
            with self.assertRaises((ValueError, OSError)):
                supervisor.read_file(path)
        with self.assertRaises((ValueError, OSError)):
            supervisor.write_file('link', base64.b64encode(b'corrupt').decode(), None)
        self.assertEqual(target.read_text(), 'private fixture')
        (self.root / 'link').unlink()
        with self.assertRaisesRegex(ValueError, 'file_limit'):
            supervisor.write_file('too-large', base64.b64encode(b'x' * (1024 * 1024 + 1)).decode(), None)
        self.assertFalse((self.root / 'too-large').exists())
        (self.root / 'hardlink').hardlink_to(target)
        with self.assertRaisesRegex(ValueError, 'unsafe'):
            supervisor.read_file('target')

    def test_protocol_rejects_replay_and_identity_mismatch_before_execution(self):
        supervisor.identity.update(runId='run-fixture', generation='generation-fixture')
        operation = dict(supervisor.identity, version=1, sequence=1, operationId='op-1', operation='list', path='.')
        for invalid in [dict(operation, runId='other-run'), dict(operation, sequence=2)]:
            with patch.object(supervisor, 'stop_group') as stop:
                with self.assertRaisesRegex(ValueError, 'operation_identity|operation_sequence'):
                    supervisor.interactive(io.BytesIO((json.dumps(invalid) + '\n').encode()))
                stop.assert_not_called()
        stream = io.BytesIO((json.dumps(operation) + '\n' + json.dumps(operation) + '\n').encode())
        with patch.object(supervisor, 'stop_group'), redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(ValueError, 'operation_sequence|operation_replay'):
                supervisor.interactive(stream)

    def test_eof_never_exports_and_quiescence_failure_stops_file_access(self):
        with self.assertRaisesRegex(RuntimeError, 'control_eof'):
            supervisor.interactive(io.BytesIO(b''))
        operation = dict(supervisor.identity, version=1, sequence=1, operationId='op-1', operation='read', path='secret')
        with patch.object(supervisor, 'stop_group', side_effect=RuntimeError('quiescence_unconfirmed')), patch.object(supervisor, 'read_file') as read:
            with self.assertRaisesRegex(RuntimeError, 'quiescence_unconfirmed'):
                supervisor.interactive(io.BytesIO((json.dumps(operation) + '\n').encode()))
            read.assert_not_called()


class ProjectImportTests(unittest.TestCase):
    def test_bounded_project_validation_preserves_every_file_without_writing(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(supervisor, 'WORK', Path(directory)):
            content = base64.b64encode(b'+' * 8192).decode()
            files = [{'path': f'src/file-{index}.txt', 'contentBase64': content} for index in range(1000)]
            decoded = supervisor.validate_import(files)
            self.assertEqual(len(decoded), 1000)
            self.assertTrue(all(data == b'+' * 8192 for _, data in decoded))
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_capacity_and_path_conflicts_are_rejected_before_any_write(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(supervisor, 'WORK', Path(directory)):
            empty = lambda path: {'path': path, 'contentBase64': ''}
            full = base64.b64encode(b'x' * (1024 * 1024)).decode()
            cases = [
                [empty(f'f{index}') for index in range(1001)],
                [{'path': f'f{index}', 'contentBase64': full} for index in range(8)] + [{'path': 'extra', 'contentBase64': 'AA=='}],
                [empty('src'), empty('src/a')],
                [empty('Src/a'), empty('src/b')],
                [empty('same'), empty('same')],
                [empty('/'.join([f'd{index}-{depth}' for depth in range(127)] + ['file'])) for index in range(65)],
            ]
            for files in cases:
                with self.subTest(paths=[item['path'] for item in files[:2]]):
                    with self.assertRaisesRegex(ValueError, 'import_limit|import_path_conflict'):
                        supervisor.validate_import(files)
                    self.assertEqual(list(Path(directory).iterdir()), [])


class PythonDependencyTests(unittest.TestCase):
    def payload(self):
        data = b'wheel transport fixture'
        digest = hashlib.sha256(data).hexdigest()
        return dict(version=1, preparationId='1'*64, sourceSha256='2'*64,
                    requirementsSha256='3'*64,
                    requirements=f'idna==3.10 --hash=sha256:{digest}\n',
                    wheels=[dict(filename='idna-3.10-py3-none-any.whl', sha256=digest,
                                 contentBase64=base64.b64encode(data).decode())])

    def test_dependency_bytes_are_separate_and_must_match_pinned_hashes(self):
        payload = self.payload()
        values = supervisor.validate_python_dependencies(payload)
        self.assertEqual(values[0], ('idna-3.10-py3-none-any.whl', b'wheel transport fixture'))
        for field, replacement in [('filename', '../idna.whl'), ('sha256', '0'*64),
                                   ('filename', 'idna-3.10-cp313-linux_aarch64.whl')]:
            invalid = self.payload()
            invalid['wheels'][0][field] = replacement
            with self.assertRaisesRegex(ValueError, 'python_dependencies_payload'):
                supervisor.validate_python_dependencies(invalid)
        invalid = self.payload()
        invalid['requirements'] = 'idna @ https://evil.test/idna.whl\n'
        with self.assertRaisesRegex(ValueError, 'python_dependencies_payload'):
            supervisor.validate_python_dependencies(invalid)

    def test_manifest_change_invalidates_the_prepared_environment(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(supervisor, 'WORK', Path(directory)):
            path = Path(directory) / 'requirements.txt'
            path.write_bytes(b'idna==3.10\n')
            with patch.object(supervisor, 'prepared_requirements_hash', hashlib.sha256(path.read_bytes()).hexdigest()):
                supervisor.check_python_manifest()
                path.write_bytes(b'idna==3.9\n')
                with self.assertRaisesRegex(ValueError, 'python_dependencies_manifest_changed'):
                    supervisor.check_python_manifest()


class NodeDependencyTests(unittest.TestCase):
    def test_installed_metadata_and_actual_files_must_remain_pure_javascript(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            package = project / 'node_modules' / 'fixture'
            package.mkdir(parents=True)
            metadata = dict(name='fixture', version='1.0.0')
            (package / 'package.json').write_text(json.dumps(metadata))
            (package / 'index.js').write_text('module.exports = 43;')
            payload = dict(packageLock=json.dumps({'packages': {'node_modules/fixture': {}}}), packages=[dict(path='node_modules/fixture', name='fixture', version='1.0.0')])
            supervisor.check_node_installation(project, payload)
            (package / 'package.json').write_text(json.dumps(dict(metadata, dependencies={'missing': '1.0.0'})))
            with self.assertRaisesRegex(RuntimeError, 'node_dependencies_install_failed'):
                supervisor.check_node_installation(project, payload)
            for change in [dict(scripts=dict(postinstall='echo must-not-run')), dict(gypfile=True)]:
                (package / 'package.json').write_text(json.dumps(dict(metadata, **change)))
                with self.assertRaisesRegex(ValueError, 'node_dependencies_native_unsupported'):
                    supervisor.check_node_installation(project, payload)
            (package / 'package.json').write_text(json.dumps(metadata))
            for name, data in [('binding.node', b'native'), ('binary', b'\x7fELFunsafe')]:
                path = package / name
                path.write_bytes(data)
                with self.assertRaisesRegex(ValueError, 'node_dependencies_native_unsupported'):
                    supervisor.check_node_installation(project, payload)
                path.unlink()
            (package / 'escape').symlink_to(project)
            with self.assertRaisesRegex(ValueError, 'node_dependencies_install_unsafe'):
                supervisor.check_node_installation(project, payload)

    def test_node_manifest_edits_invalidate_the_prepared_environment(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(supervisor, 'WORK', Path(directory)):
            path = Path(directory) / 'package.json'
            path.write_bytes(b'{"dependencies":{"fixture":"1.0.0"}}')
            with patch.object(supervisor, 'prepared_node_manifests', {'package.json': hashlib.sha256(path.read_bytes()).hexdigest()}):
                supervisor.check_node_manifests()
                path.write_bytes(b'{"dependencies":{"fixture":"2.0.0"}}')
                with self.assertRaisesRegex(ValueError, 'node_dependencies_manifest_changed'):
                    supervisor.check_node_manifests()


if __name__ == '__main__':
    unittest.main()
