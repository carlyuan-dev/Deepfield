"""Offline toolchain safety and delivered OCI behavior, using tiny local fixtures."""
import copy
import gzip
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import struct
import tarfile
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('coding_toolchain', Path(__file__).with_name('coding-toolchain.py'))
TOOL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TOOL)


def archive(entries):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode='w:gz') as target:
        for name, data, kind in entries:
            entry = tarfile.TarInfo(name)
            entry.type = kind
            entry.mode = 0o755
            if kind == tarfile.REGTYPE:
                entry.size = len(data)
                target.addfile(entry, io.BytesIO(data))
            else:
                entry.linkname = '/etc/passwd'
                target.addfile(entry)
    return stream.getvalue()


def elf(machine=62, interpreter=None):
    data = bytearray(64)
    data[:6] = b'\x7fELF\x02\x01'
    struct.pack_into('<H', data, 18, machine)
    struct.pack_into('<Q', data, 32, 64)
    struct.pack_into('<HH', data, 54, 56, int(interpreter is not None))
    if interpreter:
        raw = interpreter.encode() + b'\0'
        data.extend(struct.pack('<IIQQQQQQ', 3, 0, 120, 0, 0, len(raw), len(raw), 1))
        data.extend(raw)
    return bytes(data)


class ToolchainTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.cache = self.root / 'cache'
        self.cache.mkdir()
        content = archive([('release/rg', elf(), tarfile.REGTYPE), ('release/LICENSE', b'copyright fixture', tarfile.REGTYPE)])
        (self.cache / 'rg.tar.gz').write_bytes(content)
        self.lock = {'schemaVersion': 1, 'ripgrepVersion': '14.1.1', 'assets': {'rg': {'filename': 'rg.tar.gz', 'sha256': hashlib.sha256(content).hexdigest()}}, 'platforms': {'amd64': {'baseFiles': [], 'files': [{'asset': 'rg', 'member': 'release/rg', 'path': 'bin/rg', 'mode': '755', 'elf': {'machine': 62, 'interpreter': None, 'needed': []}}, {'asset': 'rg', 'member': 'release/LICENSE', 'path': 'licenses/ripgrep/LICENSE', 'mode': '644'}]}}}

    def tearDown(self):
        self.temp.cleanup()

    def test_context_delivers_binary_permissions_and_copyright(self):
        output = self.root / 'context'
        TOOL.context(self.lock, self.cache, 'amd64', output)
        self.assertEqual((output / 'bin/rg').read_bytes(), elf())
        self.assertEqual((output / 'bin/rg').stat().st_mode & 0o777, 0o755)
        self.assertEqual((output / 'licenses/ripgrep/LICENSE').read_bytes(), b'copyright fixture')
        with self.assertRaises(FileExistsError):
            TOOL.context(self.lock, self.cache, 'amd64', output)

    def test_corrupt_download_is_rejected_before_output(self):
        (self.cache / 'rg.tar.gz').write_bytes(b'changed')
        output = self.root / 'context'
        with self.assertRaisesRegex(ValueError, 'asset_integrity_failed'):
            TOOL.context(self.lock, self.cache, 'amd64', output)
        self.assertFalse(output.exists())

    def test_archive_rejects_traversal_links_and_duplicate_selected_files(self):
        cases = [[('../outside', b'bad', tarfile.REGTYPE), ('rg', b'good', tarfile.REGTYPE)], [('rg', b'', tarfile.SYMTYPE)], [('rg', b'a', tarfile.REGTYPE), ('rg', b'b', tarfile.REGTYPE)]]
        for entries in cases:
            with self.subTest(entries=entries):
                path = self.root / 'bad.tar.gz'
                path.write_bytes(archive(entries))
                with self.assertRaises(ValueError):
                    TOOL.archive_files(path, {'rg'})
        self.assertFalse((self.root / 'outside').exists())

    def test_elf_rejects_wrong_architecture_and_glibc_interpreter(self):
        # Substitute wrong target executables, while keeping their archive SHA
        # valid, so this exercises the independent ELF compatibility guard.
        for binary in [elf(183), elf(62, '/lib64/ld-linux-x86-64.so.2')]:
            content = archive([('release/rg', binary, tarfile.REGTYPE), ('release/LICENSE', b'copyright fixture', tarfile.REGTYPE)])
            (self.cache / 'rg.tar.gz').write_bytes(content)
            lock = copy.deepcopy(self.lock)
            lock['assets']['rg']['sha256'] = hashlib.sha256(content).hexdigest()
            with self.assertRaisesRegex(ValueError, 'elf_contract_mismatch'):
                TOOL.tool_files(lock, self.cache, 'amd64')
        self.assertEqual(TOOL.elf_info(elf(183, '/lib/ld-linux-aarch64.so.1'))['interpreter'], '/lib/ld-linux-aarch64.so.1')

    def runtime(self):
        runtime = self.root / 'runtime'
        blobs = runtime / 'blobs/sha256'
        blobs.mkdir(parents=True)
        def save(data, media):
            checksum = TOOL.digest(data)
            (blobs / checksum[7:]).write_bytes(data)
            return {'digest': checksum, 'size': len(data), 'mediaType': media}
        old_layer = archive([('etc/base-marker', b'unchanged base', tarfile.REGTYPE)])
        layer_desc = save(old_layer, TOOL.LAYER_TYPE)
        config = {'architecture': 'amd64', 'os': 'linux', 'rootfs': {'type': 'layers', 'diff_ids': [TOOL.digest(gzip.decompress(old_layer))]}, 'config': {'Env': ['PATH=/usr/local/bin:/bin']}}
        config_desc = save(json.dumps(config).encode(), 'application/vnd.oci.image.config.v1+json')
        manifest = {'schemaVersion': 2, 'config': config_desc, 'layers': [layer_desc]}
        descriptor = save(json.dumps(manifest).encode(), 'application/vnd.oci.image.manifest.v1+json')
        descriptor['platform'] = {'os': 'linux', 'architecture': 'amd64'}
        (runtime / 'index.json').write_text(json.dumps({'schemaVersion': 2, 'manifests': [descriptor]}))
        return runtime, layer_desc, config

    def test_append_preserves_base_adds_install_paths_and_diff_id(self):
        runtime, base_layer, old_config = self.runtime()
        before = {str(p.relative_to(runtime)): p.read_bytes() for p in runtime.rglob('*') if p.is_file()}
        result = TOOL.append_runtime(self.lock, self.cache, runtime, self.root / 'new-runtime')
        output = self.root / 'new-runtime'
        index = json.loads((output / 'index.json').read_text())
        manifest = json.loads(TOOL.checked_blob(output, index['manifests'][0]).read_bytes())
        config = json.loads(TOOL.checked_blob(output, manifest['config']).read_bytes())
        self.assertEqual(manifest['layers'][0], base_layer)
        self.assertEqual(len(manifest['layers']), 2)
        self.assertEqual(config['config']['Env'], old_config['config']['Env'])
        self.assertEqual(config['rootfs']['diff_ids'][:-1], old_config['rootfs']['diff_ids'])
        added = TOOL.checked_blob(output, manifest['layers'][-1]).read_bytes()
        self.assertEqual(TOOL.digest(gzip.decompress(added)), config['rootfs']['diff_ids'][-1])
        with tarfile.open(fileobj=io.BytesIO(added)) as layer:
            self.assertEqual(layer.extractfile('usr/local/bin/rg').read(), elf())
            self.assertEqual(layer.extractfile('usr/local/share/licenses/coding-toolchain/ripgrep/LICENSE').read(), b'copyright fixture')
        self.assertEqual(result['runtime'], index['manifests'][0]['digest'])
        self.assertEqual(before, {str(p.relative_to(runtime)): p.read_bytes() for p in runtime.rglob('*') if p.is_file()})
        second = TOOL.append_runtime(self.lock, self.cache, runtime, self.root / 'second-runtime')
        self.assertEqual(result, second)

    def test_missing_runtime_dependency_is_rejected(self):
        runtime, _, _ = self.runtime()
        self.lock['platforms']['amd64']['baseFiles'] = ['lib/ld-musl-x86_64.so.1']
        with self.assertRaisesRegex(ValueError, 'runtime_dependencies_missing'):
            TOOL.append_runtime(self.lock, self.cache, runtime, self.root / 'invalid-runtime')
        self.assertFalse((self.root / 'invalid-runtime').exists())

    def test_corrupt_base_blob_is_rejected(self):
        runtime, base, _ = self.runtime()
        (runtime / 'blobs/sha256' / base['digest'][7:]).write_bytes(b'corrupt')
        with self.assertRaisesRegex(ValueError, 'oci_blob_integrity_failed'):
            TOOL.append_runtime(self.lock, self.cache, runtime, self.root / 'invalid-runtime')


if __name__ == '__main__':
    unittest.main()
