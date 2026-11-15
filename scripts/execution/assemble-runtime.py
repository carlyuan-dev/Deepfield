#!/usr/bin/env python3
"""Developer build: compose pinned Python/Node OCI layouts and TypeScript offline.

Requires identical ARM64 Alpine base layer; runs no image code on the host.
Produces an OCI archive plus source digests for the managed-runtime build.
This is not the end-user downloader or a signature verifier.
"""
import argparse
import base64
import gzip
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import tarfile


TYPESCRIPT_VERSION = '5.9.3'
# Published npm registry integrity for this portable compiler distribution.
TYPESCRIPT_INTEGRITY = 'jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw=='


def typescript_layer(archive):
    data = archive.read_bytes()
    if base64.b64encode(hashlib.sha512(data).digest()).decode() != TYPESCRIPT_INTEGRITY:
        raise ValueError('typescript_integrity_failed')
    output = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as source, tarfile.open(fileobj=output, mode='w', format=tarfile.USTAR_FORMAT) as target:
        names = set()
        for member in sorted(source.getmembers(), key=lambda item: item.name):
            path = PurePosixPath(member.name)
            if not member.isfile() or path.parts[0] != 'package' or '..' in path.parts or path.is_absolute():
                raise ValueError('typescript_archive_entry')
            relative = str(path.relative_to('package'))
            if relative in names:
                raise ValueError('typescript_archive_duplicate')
            names.add(relative)
            content = source.extractfile(member).read()
            if relative == 'package.json':
                package = json.loads(content)
                if package['name'] != 'typescript' or package['version'] != TYPESCRIPT_VERSION:
                    raise ValueError('typescript_package_mismatch')
            entry = tarfile.TarInfo('usr/local/lib/node_modules/typescript/' + relative)
            entry.mode, entry.size = (0o755 if relative.startswith('bin/') else 0o644), len(content)
            target.addfile(entry, io.BytesIO(content))
        if not {'package.json', 'bin/tsc', 'lib/_tsc.js', 'LICENSE.txt'} <= names:
            raise ValueError('typescript_package_incomplete')
        entry = tarfile.TarInfo('usr/local/bin/tsc')
        entry.type, entry.mode, entry.linkname = tarfile.SYMTYPE, 0o755, '../lib/node_modules/typescript/bin/tsc'
        target.addfile(entry)
    plain = output.getvalue()
    return gzip.compress(plain, mtime=0), digest(plain)


def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def blob(root, descriptor):
    value = descriptor['digest']
    if not value.startswith('sha256:') or len(value) != 71:
        raise ValueError('invalid_digest')
    int(value[7:], 16)
    data = (root / 'blobs/sha256' / value[7:]).read_bytes()
    if digest(data) != value or len(data) != descriptor['size']:
        raise ValueError('blob_integrity_failed')
    return data


def load(root):
    index = json.loads((root / 'index.json').read_text())
    descriptors = [item for item in index['manifests'] if item.get('platform', {}).get('architecture') == 'arm64' and item.get('platform', {}).get('os') == 'linux']
    if len(descriptors) != 1:
        raise ValueError('expected_single_arm64_image')
    manifest = json.loads(blob(root, descriptors[0]))
    config = json.loads(blob(root, manifest['config']))
    if config['architecture'] != 'arm64' or config['os'] != 'linux' or len(config['rootfs']['diff_ids']) != len(manifest['layers']):
        raise ValueError('image_config_mismatch')
    return descriptors[0], manifest, config


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('python', type=Path)
    parser.add_argument('node', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--typescript', type=Path, required=True, help='Official typescript-5.9.3.tgz; pinned SHA-512 verified, no install scripts run')
    args = parser.parse_args()
    py_desc, py_manifest, config = load(args.python)
    node_desc, node_manifest, node_config = load(args.node)
    if py_manifest['layers'][0]['digest'] != node_manifest['layers'][0]['digest'] or config['rootfs']['diff_ids'][0] != node_config['rootfs']['diff_ids'][0]:
        raise ValueError('runtime_base_mismatch')
    ts_layer, ts_diff = typescript_layer(args.typescript)
    args.output.mkdir()  # Explicitly refuse overwriting a prior runtime.
    blobs = args.output / 'blobs/sha256'
    blobs.mkdir(parents=True)
    layers = []
    for root, descriptors in [(args.python, py_manifest['layers']), (args.node, node_manifest['layers'][1:])]:
        for descriptor in descriptors:
            data = blob(root, descriptor)
            (blobs / descriptor['digest'][7:]).write_bytes(data)
            layers.append(descriptor)
    config['rootfs']['diff_ids'] += node_config['rootfs']['diff_ids'][1:]
    ts_digest = digest(ts_layer)
    (blobs / ts_digest[7:]).write_bytes(ts_layer)
    layers.append({'mediaType': 'application/vnd.oci.image.layer.v1.tar+gzip', 'digest': ts_digest, 'size': len(ts_layer)})
    config['rootfs']['diff_ids'].append(ts_diff)
    config.pop('history', None)
    def save(value, media_type):
        data = json.dumps(value, sort_keys=True, separators=(',', ':')).encode()
        checksum = digest(data)
        (blobs / checksum[7:]).write_bytes(data)
        return {'mediaType': media_type, 'digest': checksum, 'size': len(data)}
    config_desc = save(config, 'application/vnd.oci.image.config.v1+json')
    manifest = {'schemaVersion':2, 'mediaType':'application/vnd.oci.image.manifest.v1+json', 'config':config_desc, 'layers':layers}
    descriptor = save(manifest, manifest['mediaType'])
    descriptor['platform'] = {'os':'linux', 'architecture':'arm64'}
    descriptor['annotations'] = {'org.opencontainers.image.ref.name':'deepfield.local/coding:runtime-2'}
    (args.output / 'index.json').write_text(json.dumps({'schemaVersion':2, 'mediaType':'application/vnd.oci.image.index.v1+json', 'manifests':[descriptor]}))
    (args.output / 'oci-layout').write_text('{"imageLayoutVersion":"1.0.0"}')
    lock = {'python': py_desc['digest'], 'node': node_desc['digest'], 'typescript': {'version': TYPESCRIPT_VERSION, 'integrity': 'sha512-' + TYPESCRIPT_INTEGRITY}, 'runtime': descriptor['digest']}
    (args.output / 'sources.json').write_text(json.dumps(lock, indent=2))
    with tarfile.open(str(args.output) + '.tar', 'w') as archive:
        for path in sorted(args.output.rglob('*')):
            if path.is_file() and path.name != 'sources.json':
                archive.add(path, arcname=str(path.relative_to(args.output)), recursive=False)
    print(json.dumps(lock))


if __name__ == '__main__':
    main()
