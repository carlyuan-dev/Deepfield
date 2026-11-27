#!/usr/bin/env python3
"""Pinned offline Coding tools. Never executes target binaries or install scripts."""
import argparse
import copy
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import struct
import subprocess
import tarfile

LOCK_PATH = Path(__file__).with_name('coding-toolchain.lock.json')
LAYER_TYPE = 'application/vnd.oci.image.layer.v1.tar+gzip'


def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def file_digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def read_lock():
    lock = json.loads(LOCK_PATH.read_text())
    if lock['schemaVersion'] != 1 or lock['ripgrepVersion'] != '14.1.1':
        raise ValueError('unsupported_toolchain_lock')
    return lock


def asset_path(cache, asset):
    filename = asset['filename']
    if PurePosixPath(filename).name != filename or filename in ('', '.', '..'):
        raise ValueError('unsafe_asset_filename')
    path = cache / filename
    if file_digest(path) != asset['sha256']:
        raise ValueError('asset_integrity_failed: ' + filename)
    return path


def download(lock, cache, arch=None):
    cache.mkdir(parents=True, exist_ok=True)
    wanted = {entry['asset'] for a, spec in lock['platforms'].items() if arch is None or a == arch for entry in spec['files']}
    for key in sorted(wanted):
        asset = lock['assets'][key]
        path = cache / asset['filename']
        if path.exists():
            asset_path(cache, asset)
            continue
        temporary = path.with_suffix(path.suffix + '.partial')
        try:
            subprocess.run(['curl', '--fail', '--location', '--silent', '--show-error', '--connect-timeout', '20', '--max-time', '180', '--proto', '=https', '--proto-redir', '=https', '--output', str(temporary), asset['url']], check=True)
            if file_digest(temporary) != asset['sha256']:
                raise ValueError('asset_integrity_failed: ' + asset['filename'])
            temporary.rename(path)
        finally:
            temporary.unlink(missing_ok=True)


def safe_name(name):
    path = PurePosixPath(name)
    if path.is_absolute() or '..' in path.parts or '\\' in name or not path.parts:
        raise ValueError('unsafe_archive_path: ' + name)
    return str(path)


def archive_files(path, wanted):
    found = {}
    # APK v2 consists of concatenated gzip/tar streams (signature/control/data).
    with tarfile.open(path, 'r:gz', ignore_zeros=True) as archive:
        for member in archive:
            name = safe_name(member.name)
            if name not in wanted:
                continue
            if name in found or not member.isfile() or member.size > 16 * 1024 * 1024:
                raise ValueError('invalid_selected_archive_entry: ' + name)
            found[name] = archive.extractfile(member).read()
    if set(found) != set(wanted):
        raise ValueError('archive_files_missing: ' + ','.join(sorted(set(wanted) - set(found))))
    return found


def elf_info(data):
    if len(data) < 64 or data[:6] != b'\x7fELF\x02\x01':
        raise ValueError('expected_elf64_little_endian')
    machine = struct.unpack_from('<H', data, 18)[0]
    phoff = struct.unpack_from('<Q', data, 32)[0]
    phsize, phnum = struct.unpack_from('<HH', data, 54)
    if phsize != 56 or phoff + phnum * phsize > len(data):
        raise ValueError('invalid_elf_program_headers')
    interp, loads, dynamic = None, [], None
    for i in range(phnum):
        kind, _, offset, address, _, size, _, _ = struct.unpack_from('<IIQQQQQQ', data, phoff + i * phsize)
        if offset + size > len(data):
            raise ValueError('invalid_elf_segment')
        if kind == 3:
            interp = data[offset:offset + size].rstrip(b'\0').decode('ascii')
        if kind == 1:
            loads.append((address, offset, size))
        if kind == 2:
            dynamic = data[offset:offset + size]
    needed, strings = [], None
    if dynamic:
        for i in range(0, len(dynamic), 16):
            tag, value = struct.unpack_from('<QQ', dynamic, i)
            if tag == 0:
                break
            if tag == 1:
                needed.append(value)
            if tag == 5:
                strings = value
    dependencies = []
    if needed:
        offsets = [offset + strings - address for address, offset, size in loads if strings is not None and address <= strings < address + size]
        if len(offsets) != 1:
            raise ValueError('invalid_elf_string_table')
        for value in needed:
            start = offsets[0] + value
            end = data.find(b'\0', start)
            if start >= len(data) or end < 0:
                raise ValueError('invalid_elf_dependency')
            dependencies.append(data[start:end].decode('ascii'))
    return {'machine': machine, 'interpreter': interp, 'needed': sorted(dependencies)}


def tool_files(lock, cache, arch):
    spec = lock['platforms'][arch]
    files, loaded = {}, {}
    for entry in spec['files']:
        key = entry['asset']
        if key not in loaded:
            asset = lock['assets'][key]
            path = asset_path(cache, asset)
            names = {e['member'] for e in spec['files'] if e['asset'] == key and 'member' in e}
            loaded[key] = archive_files(path, names) if names else {'': path.read_bytes()}
        data = loaded[key][entry.get('member', '')]
        if 'elf' in entry and elf_info(data) != entry['elf']:
            raise ValueError('elf_contract_mismatch: ' + entry['path'])
        relative = safe_name(entry['path'])
        if relative in files:
            raise ValueError('duplicate_tool_path: ' + relative)
        files[relative] = (data, int(entry['mode'], 8))
    return files


def context(lock, cache, arch, output):
    files = tool_files(lock, cache, arch)
    output.mkdir()  # Refuse overwriting existing contexts.
    for name, (data, mode) in files.items():
        path = output / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        path.chmod(mode)
    return {'architecture': arch, 'version': lock['ripgrepVersion'], 'files': sorted(files)}


def checked_blob(root, descriptor):
    checksum = descriptor['digest']
    if len(checksum) != 71 or not checksum.startswith('sha256:'):
        raise ValueError('invalid_oci_digest')
    int(checksum[7:], 16)
    path = root / 'blobs/sha256' / checksum[7:]
    if path.stat().st_size != descriptor['size'] or file_digest(path) != checksum[7:]:
        raise ValueError('oci_blob_integrity_failed: ' + checksum)
    return path


def layer(files):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode='w', format=tarfile.USTAR_FORMAT) as archive:
        for path, (data, mode) in sorted(files.items()):
            entry = tarfile.TarInfo('usr/local/' + path if not path.startswith('licenses/') else 'usr/local/share/licenses/coding-toolchain/' + path[len('licenses/'):])
            entry.size, entry.mode = len(data), mode
            archive.addfile(entry, io.BytesIO(data))
    plain = stream.getvalue()
    return gzip.compress(plain, mtime=0), digest(plain)


def append_runtime(lock, cache, runtime, output):
    index = json.loads((runtime / 'index.json').read_text())
    if len(index['manifests']) != 1:
        raise ValueError('expected_single_runtime_image')
    descriptor = index['manifests'][0]
    manifest = json.loads(checked_blob(runtime, descriptor).read_bytes())
    config = json.loads(checked_blob(runtime, manifest['config']).read_bytes())
    arch = config['architecture']
    if config['os'] != 'linux' or arch not in lock['platforms'] or descriptor.get('platform') != {'os': 'linux', 'architecture': arch} or len(config['rootfs']['diff_ids']) != len(manifest['layers']):
        raise ValueError('runtime_platform_mismatch')
    files = tool_files(lock, cache, arch)
    source_blobs = [checked_blob(runtime, desc) for desc in manifest['layers']]
    required = set(lock['platforms'][arch].get('baseFiles', []))
    present = set()
    for path in source_blobs:
        with tarfile.open(path) as archive:
            for member in archive:
                name = str(PurePosixPath(member.name))
                if name in required and (member.isfile() or member.issym()):
                    present.add(name)
                if '/.wh.' in name or name.startswith('.wh.'):
                    raise ValueError('runtime_whiteouts_unsupported')
    if required - present:
        raise ValueError('runtime_dependencies_missing: ' + ','.join(sorted(required - present)))
    data, diff_id = layer(files)
    output.mkdir()
    blobs = output / 'blobs/sha256'
    blobs.mkdir(parents=True)
    for path in source_blobs:
        target = blobs / path.name
        if target.exists():
            continue
        try:
            os.link(path, target)
        except OSError:
            shutil.copyfile(path, target)
    def save(data, media_type):
        checksum = digest(data)
        (blobs / checksum[7:]).write_bytes(data)
        return {'mediaType': media_type, 'digest': checksum, 'size': len(data)}
    def save_json(value, media_type):
        return save(json.dumps(value, sort_keys=True, separators=(',', ':')).encode(), media_type)
    layer_desc = save(data, LAYER_TYPE)
    config = copy.deepcopy(config)
    config['rootfs']['diff_ids'].append(diff_id)
    config.pop('history', None)
    config.setdefault('config', {}).setdefault('Labels', {})['org.deepfield.coding-toolchain.ripgrep'] = lock['ripgrepVersion']
    config_desc = save_json(config, 'application/vnd.oci.image.config.v1+json')
    new_manifest = {'schemaVersion': 2, 'mediaType': 'application/vnd.oci.image.manifest.v1+json', 'config': config_desc, 'layers': manifest['layers'] + [layer_desc]}
    new_desc = save_json(new_manifest, new_manifest['mediaType'])
    new_desc['platform'] = {'os': 'linux', 'architecture': arch}
    new_desc['annotations'] = {'org.opencontainers.image.ref.name': 'deepfield.local/coding:runtime-3'}
    (output / 'index.json').write_text(json.dumps({'schemaVersion': 2, 'mediaType': 'application/vnd.oci.image.index.v1+json', 'manifests': [new_desc]}))
    (output / 'oci-layout').write_text('{"imageLayoutVersion":"1.0.0"}')
    sources = {'baseRuntime': descriptor['digest'], 'runtime': new_desc['digest'], 'toolchainLock': digest(LOCK_PATH.read_bytes()), 'ripgrepVersion': lock['ripgrepVersion'], 'layer': layer_desc, 'diffId': diff_id}
    (output / 'sources.json').write_text(json.dumps(sources, indent=2) + '\n')
    return sources


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    for name in ('download', 'context', 'append'):
        command = sub.add_parser(name)
        command.add_argument('--cache', type=Path, required=True)
        if name != 'append':
            command.add_argument('--arch', choices=('amd64', 'arm64'), required=name == 'context')
        if name != 'download':
            command.add_argument('--output', type=Path, required=True)
        if name == 'append':
            command.add_argument('--runtime', type=Path, required=True)
            command.add_argument('--tar', action='store_true')
    args = parser.parse_args()
    lock = read_lock()
    if args.command == 'download':
        download(lock, args.cache, args.arch)
        result = {'downloaded': True}
    elif args.command == 'context':
        result = context(lock, args.cache, args.arch, args.output)
    else:
        result = append_runtime(lock, args.cache, args.runtime, args.output)
        if args.tar:
            with tarfile.open(str(args.output) + '.tar', 'x') as archive:
                for path in sorted(args.output.rglob('*')):
                    if path.is_file() and path.name != 'sources.json':
                        archive.add(path, arcname=str(path.relative_to(args.output)), recursive=False)
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    main()
