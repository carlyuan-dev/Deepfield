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

tree = {}
for entry in git('ls-tree', '-rz', request['baseCommit']).split(b'\0'):
    if not entry:
        continue
    metadata, path = entry.split(b'\t', 1)
    mode, kind, blob = metadata.decode('ascii').split(' ')
    if kind != 'blob' or mode not in ('100644', '100755'):
        raise ValueError('coding_eval_source_entry_unsupported')
    tree[path.decode('utf-8')] = (int(mode, 8), blob)

files = []
directories = []
total = 0
for directory, dirs, names in os.walk(root, followlinks=False):
    if Path(directory) == root:
        dirs.remove('.git')
    for name in sorted(dirs + names):
        path = Path(directory) / name
        relative = path.relative_to(root).as_posix()
        info = path.lstat()
        if len(files) + len(directories) >= request['maxEntries']:
            raise ValueError('coding_eval_source_capacity')
        if stat.S_ISLNK(info.st_mode) or not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
            raise ValueError('coding_eval_source_entry_unsupported')
        if stat.S_ISDIR(info.st_mode):
            directories.append(relative)
            continue
        if info.st_nlink != 1:
            raise ValueError('coding_eval_source_entry_unsupported')
        total += info.st_size
        if len(files) >= request['maxFiles'] or total > request['maxBytes'] or info.st_size > request['maxFileBytes']:
            raise ValueError('coding_eval_source_capacity')
        data = path.read_bytes()
        if len(data) != info.st_size:
            raise ValueError('coding_eval_source_changed')
        original = tree.get(relative)
        if original and hashlib.sha1(b'blob ' + str(len(data)).encode('ascii') + b'\0' + data).hexdigest() != original[1]:
            raise ValueError('coding_eval_base_content_changed')
        mode = original[0] if original else 0o100755 if info.st_mode & 0o111 else 0o100644
        files.append(dict(path=relative, type='file', bytes=len(data), sha256=hashlib.sha256(data).hexdigest(), mode=mode, contentBase64=base64.b64encode(data).decode('ascii')))
if set(tree) - {item['path'] for item in files}:
    raise ValueError('coding_eval_base_content_changed')
files.sort(key=lambda item: item['path'])
directories.sort()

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
    print(json.dumps(dict(files=files, directories=directories)))
else:
    raise ValueError('coding_eval_prepare_action_invalid')
