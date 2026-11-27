# Trusted preparation program. Invoked with python -I -S in an isolated image;
# never imports project code or reads the scoring task directory.
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys

request = json.loads(sys.argv[1])
root = Path('/testbed')
environment = {'PATH': '/usr/bin:/bin', 'HOME': '/tmp', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_ATTR_NOSYSTEM': '1', 'GIT_AUTHOR_DATE': '2000-01-01T00:00:00Z', 'GIT_COMMITTER_DATE': '2000-01-01T00:00:00Z'}
def git(*args):
    return subprocess.check_output(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', '-C', str(root), *args], env=environment)

if root.is_symlink() or not root.is_dir() or (root / '.git').is_symlink() or not (root / '.git').is_dir():
    raise ValueError('coding_eval_image_checkout_invalid')
# Official scorer injects these after Agent execution. Reject a reused scoring
# container/image rather than laundering its patch or test assets into a run.
for path in ['/tmp/patch.diff', '/eval.sh', '/gold.patch', '/test.patch']:
    if os.path.lexists(path):
        raise ValueError('coding_eval_scoring_material_present')

MAX_MANIFEST = 16 * 1024 * 1024
CHUNK = 65536

def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')

def emit(kind, **value):
    print(encoded(dict(kind=kind, **value)).decode(), flush=True)

# Git metadata is bounded independently of source bytes, and never includes a
# blob body. A streaming NUL reader also avoids an unbounded ls-tree result.
tree = {}
process = subprocess.Popen(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', str(root), 'ls-tree', '-rz', request['baseCommit']], env=environment, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
try:
    pending = b''
    metadata_bytes = 0
    while True:
        chunk = process.stdout.read(CHUNK)
        if not chunk:
            break
        pending += chunk
        while b'\0' in pending:
            entry, pending = pending.split(b'\0', 1)
            metadata_bytes += len(entry) + 1
            if metadata_bytes > MAX_MANIFEST or len(tree) >= request['maxEntries']:
                raise ValueError('coding_eval_source_capacity')
            metadata, path = entry.split(b'\t', 1)
            mode, kind, blob = metadata.decode('ascii').split(' ')
            if kind != 'blob' or mode not in ('100644', '100755', '120000'):
                raise ValueError('coding_eval_source_entry_unsupported')
            tree[path.decode('utf-8')] = (int(mode, 8), blob)
        if len(pending) > 8192:
            raise ValueError('coding_eval_source_path')
    if pending or process.wait() != 0:
        raise ValueError('coding_eval_base_tree_invalid')
finally:
    process.stdout.close()
    if process.poll() is None:
        process.kill()
    process.wait()

def stamp(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_nlink, info.st_mode, info.st_mtime_ns, info.st_ctime_ns)

def scan_file(relative, publish=None):
    path = root / relative
    before = path.lstat()
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or stamp(info) != stamp(before):
            raise ValueError('coding_eval_source_changed')
        sha256 = hashlib.sha256()
        blob = hashlib.sha1(b'blob ' + str(info.st_size).encode('ascii') + b'\0')
        size = 0
        while chunk := os.read(descriptor, CHUNK):
            if size + len(chunk) > info.st_size:
                raise ValueError('coding_eval_source_changed')
            sha256.update(chunk)
            blob.update(chunk)
            if publish:
                publish(size, chunk)
            size += len(chunk)
        if size != info.st_size or stamp(os.fstat(descriptor)) != stamp(before) or stamp(path.lstat()) != stamp(before):
            raise ValueError('coding_eval_source_changed')
        original = tree.get(relative)
        if original and (original[0] == 0o120000 or blob.hexdigest() != original[1]):
            raise ValueError('coding_eval_base_content_changed')
        mode = original[0] if original else 0o100755 if info.st_mode & 0o111 else 0o100644
        return dict(path=relative, bytes=size, sha256=sha256.hexdigest(), mode=mode)
    finally:
        os.close(descriptor)

def scan_link(relative):
    path = root / relative
    before = path.lstat()
    target = os.readlink(path)
    content = target.encode('utf-8')
    if not target or len(content) > 4096 or stamp(path.lstat()) != stamp(before):
        raise ValueError('coding_eval_source_changed')
    original = tree.get(relative)
    blob = hashlib.sha1(b'blob ' + str(len(content)).encode('ascii') + b'\0' + content).hexdigest()
    if original and (original[0] != 0o120000 or blob != original[1]):
        raise ValueError('coding_eval_base_content_changed')
    return dict(path=relative, target=target)

files, directories, links = [], [], []
total = manifest_bytes = 0
for directory, dirs, names in os.walk(root, followlinks=False):
    if Path(directory) == root:
        dirs.remove('.git')
    for name in sorted(dirs + names):
        path = Path(directory) / name
        relative = path.relative_to(root).as_posix()
        info = path.lstat()
        if len(files) + len(directories) + len(links) >= request['maxEntries']:
            raise ValueError('coding_eval_source_capacity')
        if not (stat.S_ISLNK(info.st_mode) or stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)) or (stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
            raise ValueError('coding_eval_source_entry_unsupported')
        if stat.S_ISLNK(info.st_mode):
            row = scan_link(relative)
            links.append(row)
        elif stat.S_ISDIR(info.st_mode):
            row = dict(path=relative, mode=info.st_mode & 0o777)
            directories.append(row)
        else:
            total += info.st_size
            if len(files) >= request['maxFiles'] or total > request['maxBytes'] or info.st_size > request['maxFileBytes']:
                raise ValueError('coding_eval_source_capacity')
            row = scan_file(relative)
            files.append(row)
        manifest_bytes += len(encoded(row)) + 1
        if manifest_bytes > MAX_MANIFEST:
            raise ValueError('coding_eval_source_manifest_limit')
if set(tree) - {item['path'] for item in files + links}:
    raise ValueError('coding_eval_base_content_changed')
files.sort(key=lambda item: item['path'].encode('utf-8'))
directories.sort(key=lambda item: item['path'].encode('utf-8'))
links.sort(key=lambda item: item['path'].encode('utf-8'))
manifest_bytes = len(encoded(dict(files=files, directories=directories, links=links)))
if manifest_bytes > MAX_MANIFEST:
    raise ValueError('coding_eval_source_manifest_limit')

if request['action'] == 'sanitize':
    # Git history from the original image is never available to the workload.
    # A new one-commit repository contains the complete validated source only.
    shutil.rmtree(root / '.git')
    for item in files:
        (root / item['path']).chmod(0o755 if item['mode'] == 0o100755 else 0o644)
    git('init', '--template=/dev/null', '--initial-branch=baseline')
    (root / '.git/info').mkdir(exist_ok=True)
    (root / '.git/info/attributes').write_text('* -filter -ident -text diff\n')
    git('add', '--all', '--force', '--', '.')
    git('-c', 'user.name=Deepfield baseline', '-c', 'user.email=baseline@example.invalid', 'commit', '--no-verify', '--allow-empty', '-m', 'Prepared baseline')
    # The original base commit remains in host provenance, not as an extra ref.
    if len(git('rev-list', '--all').splitlines()) != 1 or git('remote').strip():
        raise ValueError('coding_eval_git_sanitization_failed')
elif request['action'] == 'export':
    emit('prepareBegin', version=2, count=len(files), directoryCount=len(directories), linkCount=len(links), totalBytes=total, manifestBytes=manifest_bytes)
    for kind, rows, key in [('prepareManifest', files, 'files'), ('prepareDirectories', directories, 'directories'), ('prepareLinks', links, 'links')]:
        offset = 0
        while offset < len(rows):
            page = []
            size = 2
            for row in rows[offset:offset + 256]:
                extra = len(encoded(row)) + (1 if page else 0)
                if size + extra > 512 * 1024:
                    break
                page.append(row)
                size += extra
            if not page:
                raise ValueError('coding_eval_source_manifest_limit')
            emit(kind, offset=offset, **{key: page})
            offset += len(page)
    emit('prepareManifestEnd')
    for index, row in enumerate(files):
        actual = scan_file(row['path'], lambda offset, data: emit('prepareData', index=index, offset=offset, data=base64.b64encode(data).decode('ascii')))
        if actual != row:
            raise ValueError('coding_eval_source_changed')
        emit('prepareFileEnd', index=index, bytes=row['bytes'])
    emit('prepareEnd')
else:
    raise ValueError('coding_eval_prepare_action_invalid')
