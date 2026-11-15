"""Stage-0 guest supervisor. Linux ARM64 only; no host paths or credentials.

A single bounded request exercises import -> commands -> quiesce -> read-only
export. This is a developer prototype, not yet a public Coding RPC service.
Invoke with the trusted interpreter's -I -S flags and clean environment.
"""
import base64
import ctypes
import errno
import hashlib
import json
import os
from pathlib import Path
import platform
import resource
import re
import selectors
import stat
import subprocess
import sys
import time
import tempfile
import unicodedata
import uuid

MAX_REQUEST = 32 * 1024 * 1024
MAX_FILES = 1000
MAX_ENTRIES = 8192
MAX_BYTES = 8 * 1024 * 1024
MAX_OUTPUT = 64 * 1024
MAX_FILE = 1024 * 1024
MAX_OPERATION_FRAME = 2 * 1024 * 1024
WORK = Path('/workspace')
CG = Path('/sys/fs/cgroup')
libc = ctypes.CDLL(None, use_errno=True)
identity = {}
prepared_requirements_hash = None
python_site = None
prepared_node_manifests = {}
node_site = None


def emit(kind, **values):
    print(json.dumps(dict(identity, kind=kind, **values), separators=(',', ':')), flush=True)


def write(path, value):
    path.write_text(str(value))


def stop_group(group):
    write(group / 'cgroup.kill', '1')
    deadline = time.monotonic() + 3
    while 'populated 1' in (group / 'cgroup.events').read_text():
        if time.monotonic() >= deadline:
            raise RuntimeError('quiescence_unconfirmed')
        time.sleep(.01)


def setup_groups():
    (CG / 'control').mkdir()
    (CG / 'work').mkdir()
    write(CG / 'control/cgroup.procs', os.getpid())
    if (CG / 'cgroup.procs').read_text().strip():
        raise RuntimeError('unexpected_control_process')
    write(CG / 'cgroup.subtree_control', '+cpu +memory +pids')
    write(CG / 'work/memory.max', 192 * 1024 * 1024)
    write(CG / 'work/pids.max', 64)
    write(CG / 'work/cpu.max', '100000 100000')
    write(CG / 'work/memory.oom.group', 1)
    write(CG / 'work/cgroup.subtree_control', '+cpu +memory +pids')


def restrict_child(group):
    # Runs before any untrusted instruction; all descendants inherit this group.
    write(group / 'cgroup.procs', os.getpid())
    # Drop the bounding/ambient sets while still privileged; setuid then clears
    # effective/permitted, and an explicit capset clears inheritable as well.
    for capability in range(41):
        if libc.prctl(24, capability, 0, 0, 0) != 0 and ctypes.get_errno() != errno.EINVAL:
            os._exit(125)
    if libc.prctl(47, 4, 0, 0, 0) != 0:
        os._exit(125)
    os.setgroups([])
    os.setgid(1000)
    os.setuid(1000)
    header = (ctypes.c_uint * 2)(0x20080522, 0)
    caps = (ctypes.c_uint * 6)()
    if libc.capset(ctypes.byref(header), ctypes.byref(caps)) != 0:
        os._exit(125)
    resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_BYTES, MAX_BYTES))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    # AArch64 seccomp: verify architecture, block io_uring and AF_VSOCK socket
    # and socketpair. Domain is a C int, so inspect only its low 32 bits.
    class Filter(ctypes.Structure):
        _fields_ = [('code', ctypes.c_ushort), ('jt', ctypes.c_ubyte), ('jf', ctypes.c_ubyte), ('k', ctypes.c_uint)]
    class Program(ctypes.Structure):
        _fields_ = [('length', ctypes.c_ushort), ('filter', ctypes.POINTER(Filter))]
    ins = [(0x20,0,0,4), (0x15,1,0,0xc00000b7), (0x06,0,0,0x80000000),
           (0x20,0,0,0),
           (0x15,0,1,425), (0x06,0,0,0x00050000 | errno.EPERM),
           (0x15,0,1,426), (0x06,0,0,0x00050000 | errno.EPERM),
           (0x15,0,1,427), (0x06,0,0,0x00050000 | errno.EPERM),
           (0x15,1,0,198), (0x15,0,3,199), (0x20,0,0,16),
           (0x15,0,1,40), (0x06,0,0,0x00050000 | errno.EPERM),
           (0x06,0,0,0x7fff0000)]
    filters = (Filter * len(ins))(*(Filter(*row) for row in ins))
    program = Program(len(ins), filters)
    if libc.prctl(38, 1, 0, 0, 0) != 0 or libc.prctl(22, 2, ctypes.byref(program), 0, 0) != 0:
        os._exit(125)


def reap_adopted_children():
    # The supervisor is PID 1 in this namespace. Reap detached orphans after
    # Popen has collected its own child, otherwise zombie PIDs retain quota.
    deadline = time.monotonic() + 3
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid == 0:
            if time.monotonic() >= deadline:
                raise RuntimeError('orphan_reap_unconfirmed')
            time.sleep(.01)


def execute(command, index, emit_result=True, preparing=False):
    if not preparing:
        check_python_manifest()
        check_node_manifests()
    if not isinstance(command, dict) or not isinstance(command.get('command'), str) or len(command['command']) > 16384:
        raise ValueError('invalid_command')
    timeout = command.get('timeoutSeconds', 10)
    if type(timeout) not in (int, float) or not 0 < timeout <= 30:
        raise ValueError('invalid_timeout')
    group = CG / 'work' / str(index)
    group.mkdir()
    output = bytearray()
    truncated = False
    timed_out = False
    output_bytes = 0
    environment = {'PATH':'/usr/local/bin:/usr/bin:/bin', 'HOME':'/tmp' if preparing else '/workspace', 'TMPDIR':'/tmp'}
    if python_site and not preparing:
        environment.update(PATH=str(python_site / 'bin') + ':' + environment['PATH'], PYTHONPATH=str(python_site))
    if node_site and not preparing:
        environment['PATH'] = str(node_site / '.bin') + ':' + environment['PATH']
    process = subprocess.Popen(['/bin/sh', '-c', command['command']], cwd=Path('/tmp') if preparing else WORK,
        # Tool caches belong to the task VM's bounded scratch disk, not the
        # source/export tree (e.g. Node's compiler cache can exceed MAX_FILE).
        env=environment,
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        close_fds=True, preexec_fn=lambda: restrict_child(group))
    selector = selectors.DefaultSelector()
    selector.register(process.stdout, selectors.EVENT_READ)
    deadline = time.monotonic() + timeout
    try:
        while process.poll() is None:
            if time.monotonic() >= deadline:
                timed_out = True
                break
            for key, _ in selector.select(.05):
                chunk = os.read(key.fd, 65536)
                if not chunk:
                    selector.unregister(key.fd)
                    continue
                room = MAX_OUTPUT - len(output)
                output_bytes += len(chunk)
                output.extend(chunk[:room])
                truncated |= len(chunk) > room
        # Normal parent exit also terminates detached/background descendants.
        stop_group(group)
        process.wait(timeout=3)
        reap_adopted_children()
        while True:
            chunk = os.read(process.stdout.fileno(), 65536)
            if not chunk:
                break
            room = MAX_OUTPUT - len(output)
            output_bytes += len(chunk)
            output.extend(chunk[:room])
            truncated |= len(chunk) > room
        result = dict(version=1, index=index, exitCode=process.returncode, timedOut=timed_out,
             output=output.decode('utf-8', 'replace'), truncated=truncated,
             outputBytes=output_bytes, retainedBytes=len(output))
        if emit_result:
            emit('command', **result)
        return result
    finally:
        selector.close()
        process.stdout.close()
        stop_group(group)
        process.wait(timeout=3)
        reap_adopted_children()
        group.rmdir()


def checked_path(value):
    if not isinstance(value, str) or len(value) > 4096:
        raise ValueError('invalid_path')
    parts = value.split('/')
    if len(parts) > 128 or any(p in ('', '.', '..') for p in parts) or '\\' in value or ':' in value or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise ValueError('invalid_path')
    return WORK.joinpath(*parts)


def scan_workspace():
    """Only called with the entire workload cgroup empty. Never follows links."""
    entries = []
    total = 0
    visited = 0
    names_seen = set()
    for directory, dirs, names in os.walk(WORK, followlinks=False):
        for name in sorted(dirs + names):
            path = Path(directory) / name
            relative = str(path.relative_to(WORK))
            checked_path(relative)
            key = unicodedata.normalize('NFC', relative).lower()
            visited += 1
            if visited > MAX_ENTRIES or key in names_seen or any(len(p.encode()) > 255 or p.endswith(('.', ' ')) for p in relative.split('/')):
                raise ValueError('unsafe_workspace_entry')
            names_seen.add(key)
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode) or not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)) or (stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
                raise ValueError('unsafe_workspace_entry')
            if stat.S_ISREG(info.st_mode):
                if info.st_size > MAX_FILE:
                    raise ValueError('file_limit')
                total += info.st_size
                entries.append(dict(path=relative, kind='file', bytes=info.st_size))
            else:
                entries.append(dict(path=relative, kind='directory', bytes=0))
    if total > MAX_BYTES or sum(e['kind'] == 'file' for e in entries) > MAX_FILES:
        raise ValueError('workspace_limit')
    return sorted(entries, key=lambda row: row['path'])


def parent_descriptor(value, create=False):
    checked_path(value)
    parts = value.split('/')
    descriptor = os.open(WORK, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in parts[:-1]:
            if create:
                try:
                    os.mkdir(name, mode=0o755, dir_fd=descriptor)
                    if os.getuid() == 0:
                        os.chown(name, 1000, 1000, dir_fd=descriptor, follow_symlinks=False)
                except FileExistsError:
                    pass
            following = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = following
        return descriptor, parts[-1]
    except BaseException:
        os.close(descriptor)
        raise


def read_bytes(value):
    parent, name = parent_descriptor(value)
    try:
        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        try:
            info = os.fstat(descriptor)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError('unsafe_workspace_entry')
            if info.st_size > MAX_FILE:
                raise ValueError('file_limit')
            data = bytearray()
            while chunk := os.read(descriptor, min(65536, MAX_FILE + 1 - len(data))):
                data.extend(chunk)
                if len(data) > MAX_FILE:
                    raise ValueError('file_limit')
            after = os.fstat(descriptor)
            if len(data) != info.st_size or (after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns, after.st_nlink) != (info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, 1):
                raise ValueError('file_changed')
            return bytes(data)
        finally:
            os.close(descriptor)
    finally:
        os.close(parent)


def read_file(value):
    scan_workspace()
    data = read_bytes(value)
    if b'\0' in data:
        raise ValueError('binary_file')
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError:
        raise ValueError('binary_file') from None
    return dict(text=text, version=hashlib.sha256(data).hexdigest())


def list_files(value):
    entries = scan_workspace()
    if value in ('', '.'):
        prefix = ''
    else:
        checked_path(value)
        if not any(row['path'] == value and row['kind'] == 'directory' for row in entries):
            raise ValueError('directory_not_found')
        prefix = value + '/'
    return [row for row in entries if row['path'].startswith(prefix) and '/' not in row['path'][len(prefix):]]


def search_files(value, query, offset=0, limit=100):
    """One read-only operation; file-index cursors match snapshot search semantics.

    The workload is quiescent for the entire operation. Scan once, then use the
    same descriptor-based reads as read_file without rescanning per file.
    """
    if value not in ('', '.'):
        checked_path(value)
    if not isinstance(query, str) or not 1 <= len(query) <= 200 or type(offset) is not int or not 0 <= offset <= 50000 or type(limit) is not int or not 1 <= limit <= 200:
        raise ValueError('invalid_search')
    entries = scan_workspace()
    key = '' if value in ('', '.') else value
    if key and not any(row['path'] == key for row in entries):
        raise ValueError('file_not_found')
    files = [row for row in entries if row['kind'] == 'file' and (not key or row['path'] == key or row['path'].startswith(key + '/'))]
    index, scanned, size = offset, 0, 0
    matches, truncated = [], False
    while index < len(files) and scanned < 200:
        row = files[index]
        if size + row['bytes'] > 4 * MAX_FILE:
            break
        size += row['bytes']
        index += 1
        scanned += 1
        data = read_bytes(row['path'])
        if b'\0' in data:
            truncated = True
            continue
        try:
            text = data.decode('utf-8')
        except UnicodeDecodeError:
            truncated = True
            continue
        for line, content in enumerate(text.split('\n'), 1):
            if query not in content:
                continue
            if len(matches) >= limit:
                truncated = True
                break
            if len(content) > 1000:
                truncated = True
            matches.append(dict(path=row['path'], line=line, text=content[:1000]))
        if len(matches) >= limit:
            break
    return dict(matches=matches, truncated=truncated, **({'nextOffset': index} if index < len(files) else {}))


def write_file(value, content, expected):
    checked_path(value)
    if not isinstance(content, str) or len(content) > ((MAX_FILE + 2) // 3) * 4:
        raise ValueError('file_limit')
    try:
        data = base64.b64decode(content, validate=True)
    except Exception:
        raise ValueError('invalid_content') from None
    if len(data) > MAX_FILE:
        raise ValueError('file_limit')
    if base64.b64encode(data).decode('ascii') != content:
        raise ValueError('invalid_content')
    entries = scan_workspace()
    # Validate the entire proposed path before mkdir/open can change the tree.
    # The receiving host uses NFC + lower-case keys on case-insensitive macOS.
    portable = {unicodedata.normalize('NFC', row['path']).lower(): row for row in entries}
    parts = value.split('/')
    for index in range(1, len(parts) + 1):
        prefix = '/'.join(parts[:index])
        existing = portable.get(unicodedata.normalize('NFC', prefix).lower())
        if existing and (existing['path'] != prefix or (index < len(parts) and existing['kind'] != 'directory')):
            raise ValueError('unsafe_workspace_entry')
    old = next((row for row in entries if row['path'] == value), None)
    if old is not None:
        if old['kind'] != 'file':
            raise ValueError('unsafe_workspace_entry')
        if not isinstance(expected, str) or len(expected) != 64 or expected != hashlib.sha256(read_bytes(value)).hexdigest():
            raise ValueError('version_conflict')
    elif expected is not None:
        raise ValueError('version_conflict')
    if sum(row['bytes'] for row in entries) - (old['bytes'] if old else 0) + len(data) > MAX_BYTES or sum(row['kind'] == 'file' for row in entries) + (0 if old else 1) > MAX_FILES:
        raise ValueError('workspace_limit')
    existing = {row['path'] for row in entries}
    parts = value.split('/')
    missing_parents = sum('/'.join(parts[:index]) not in existing for index in range(1, len(parts)))
    if len(entries) + missing_parents + (0 if old else 1) > MAX_ENTRIES:
        raise ValueError('workspace_limit')
    parent, name = parent_descriptor(value, create=True)
    temporary = '.deepfield-write-' + uuid.uuid4().hex
    try:
        # Atomic replacement must retain the existing file's ordinary mode,
        # independently of the supervisor's umask. Never inherit special bits.
        mode = 0o600
        if old is not None:
            source = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            try:
                info = os.fstat(source)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise ValueError('unsafe_workspace_entry')
                mode = info.st_mode & 0o777
            finally:
                os.close(source)
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        try:
            with os.fdopen(descriptor, 'wb', closefd=False) as stream:
                stream.write(data)
                stream.flush()
                os.fsync(descriptor)
            if os.getuid() == 0:
                os.fchown(descriptor, 1000, 1000)
            os.fchmod(descriptor, mode)
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        os.rename(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
        os.fsync(parent)
    finally:
        try:
            os.unlink(temporary, dir_fd=parent)
        except FileNotFoundError:
            pass
        os.close(parent)
    return dict(version=hashlib.sha256(data).hexdigest())


SAFE_OPERATION_ERRORS = {'invalid_path', 'file_limit', 'workspace_limit', 'unsafe_workspace_entry',
    'version_conflict', 'invalid_content', 'binary_file', 'directory_not_found', 'file_not_found', 'invalid_search', 'invalid_command', 'invalid_timeout', 'command_limit', 'python_dependencies_manifest_changed', 'node_dependencies_manifest_changed'}


def interactive(stream):
    sequence = 0
    commands = 0
    operation_ids = set()
    while True:
        frame = stream.readline(MAX_OPERATION_FRAME + 1)
        if not frame:
            raise RuntimeError('control_eof')
        if len(frame) > MAX_OPERATION_FRAME or not frame.endswith(b'\n'):
            raise ValueError('operation_frame_limit')
        request = json.loads(frame)
        if not isinstance(request, dict) or type(request.get('version')) is not int or request['version'] != 1 or any(request.get(key) != identity[key] for key in ('runId', 'generation')):
            raise ValueError('operation_identity')
        if type(request.get('sequence')) is not int or request['sequence'] != sequence + 1 or sequence >= 120:
            raise ValueError('operation_sequence')
        operation_id = request.get('operationId')
        if not isinstance(operation_id, str) or not 1 <= len(operation_id) <= 128 or operation_id in operation_ids:
            raise ValueError('operation_replay')
        operation_ids.add(operation_id)
        sequence += 1
        operation = request.get('operation')
        # File access and command admission share this quiescence barrier.
        stop_group(CG / 'work')
        if operation == 'close':
            return
        try:
            if operation == 'read':
                result = read_file(request.get('path'))
            elif operation == 'list':
                result = list_files(request.get('path'))
            elif operation == 'search':
                result = search_files(request.get('path'), request.get('query'), request.get('offset', 0), request.get('limit', 100))
            elif operation == 'write':
                if 'expectedVersion' not in request:
                    raise ValueError('version_conflict')
                result = write_file(request.get('path'), request.get('contentBase64'), request['expectedVersion'])
            elif operation == 'exec':
                if commands >= 40:
                    raise ValueError('command_limit')
                result = execute(request, commands, emit_result=False)
                commands += 1
            else:
                raise ValueError('operation_type')
            emit('operation', version=1, sequence=sequence, operationId=operation_id, ok=True, result=result)
        except (ValueError, FileNotFoundError, FileExistsError, NotADirectoryError, IsADirectoryError, PermissionError) as error:
            # Unexpected filesystem failures during a mutation may occur after
            # a partial staging write. They cannot claim a definite rejection.
            if operation == 'write' and not isinstance(error, ValueError):
                raise
            code = str(error) if str(error) in SAFE_OPERATION_ERRORS else 'file_operation_failed'
            emit('operation', version=1, sequence=sequence, operationId=operation_id, ok=False, error=code)


def probe_readonly(directory):
    # Never follow or truncate an entry supplied by a workload. A pre-existing
    # entry fails closed; even a symlink outside the read-only mount is untouched.
    parent = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fd = os.open('.readonly-probe', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o600, dir_fd=parent)
        except OSError as error:
            if error.errno != errno.EROFS:
                raise
        else:
            os.close(fd)
            os.unlink('.readonly-probe', dir_fd=parent)
            raise RuntimeError('workspace_still_writable')
    finally:
        os.close(parent)


def validate_import(files):
    """Validate the entire request before creating the workspace or any file."""
    if not isinstance(files, list) or len(files) > MAX_FILES:
        raise ValueError('import_limit')
    total = 0
    decoded = []
    entries = {}
    file_paths = set()
    for item in files:
        path = checked_path(item['path'])
        value = item['path']
        content = item['contentBase64']
        if not isinstance(content, str) or len(content) > ((MAX_FILE + 2) // 3) * 4:
            raise ValueError('file_limit')
        data = base64.b64decode(content, validate=True)
        if len(data) > MAX_FILE:
            raise ValueError('file_limit')
        if base64.b64encode(data).decode('ascii') != content:
            raise ValueError('invalid_content')
        total += len(data)
        if total > MAX_BYTES:
            raise ValueError('import_limit')
        parts = value.split('/')
        for index in range(1, len(parts) + 1):
            prefix = '/'.join(parts[:index])
            key = unicodedata.normalize('NFC', prefix).lower()
            kind = 'file' if index == len(parts) else 'directory'
            if any(len(p.encode()) > 255 or p.endswith(('.', ' ')) for p in parts):
                raise ValueError('invalid_path')
            if key in entries and entries[key] != (prefix, kind):
                raise ValueError('import_path_conflict')
            entries[key] = (prefix, kind)
            if len(entries) > MAX_ENTRIES:
                raise ValueError('import_limit')
        if value in file_paths:
            raise ValueError('import_path_conflict')
        file_paths.add(value)
        decoded.append((path, data))
    return decoded


def validate_python_dependencies(payload):
    if not isinstance(payload, dict) or payload.get('version') != 1 or any(
            not isinstance(payload.get(key), str) or not re.fullmatch('[a-f0-9]{64}', payload[key])
            for key in ('preparationId', 'sourceSha256', 'requirementsSha256')):
        raise ValueError('python_dependencies_payload')
    wheels = payload.get('wheels')
    requirements = payload.get('requirements')
    if not isinstance(wheels, list) or not 1 <= len(wheels) <= 32 or not isinstance(requirements, str) or len(requirements.encode()) > 16384:
        raise ValueError('python_dependencies_payload')
    decoded = []
    lines = []
    total = 0
    names = set()
    for wheel in wheels:
        name = wheel.get('filename')
        digest = wheel.get('sha256')
        content = wheel.get('contentBase64')
        if not isinstance(name, str) or not re.fullmatch(r'[a-zA-Z0-9_.]+-[0-9][a-zA-Z0-9_.]*-py3-none-any\.whl', name) or name in names or not isinstance(digest, str) or not re.fullmatch('[a-f0-9]{64}', digest) or not isinstance(content, str) or len(content) > ((4 * 1024 * 1024 + 2) // 3) * 4:
            raise ValueError('python_dependencies_payload')
        data = base64.b64decode(content, validate=True)
        total += len(data)
        if len(data) > 4 * 1024 * 1024 or total > 8 * 1024 * 1024 or base64.b64encode(data).decode() != content or hashlib.sha256(data).hexdigest() != digest:
            raise ValueError('python_dependencies_payload')
        names.add(name)
        package, version = name.split('-')[:2]
        lines.append(f'{re.sub(r"[-_.]+", "-", package.lower())}=={version} --hash=sha256:{digest}\n')
        decoded.append((name, data))
    if ''.join(lines) != requirements:
        raise ValueError('python_dependencies_payload')
    return decoded


def check_python_manifest():
    # An edit to the lock invalidates the installed environment before the next
    # command. A later task prepares the new snapshot; file export stays usable.
    try:
        current = hashlib.sha256(read_bytes('requirements.txt')).hexdigest()
    except FileNotFoundError:
        current = None
    if current != prepared_requirements_hash:
        raise ValueError('python_dependencies_manifest_changed')


def prepare_python_dependencies(payload, decoded):
    global python_site
    root = Path(tempfile.mkdtemp(prefix='deepfield-python-', dir='/tmp'))
    root.chmod(0o755)
    wheels = root / 'wheels'
    wheels.mkdir(mode=0o755)
    for filename, data in decoded:
        (wheels / filename).write_bytes(data)
    requirements = root / 'requirements.txt'
    requirements.write_text(payload['requirements'])
    python_site = root / 'site'
    python_site.mkdir(mode=0o755)
    os.chown(python_site, 1000, 1000)
    # Isolated pip cannot import source-tree pip.py or load user config. All
    # wheel handling happens in the same bounded non-root workload as commands.
    command = f'/usr/local/bin/python3 -I -m pip --isolated install --disable-pip-version-check --no-input --no-cache-dir --no-index --only-binary=:all: --require-hashes --ignore-installed --no-compile --find-links={wheels} --target={python_site} --requirement={requirements}'
    result = execute(dict(command=command, timeoutSeconds=30), 'python-prepare', emit_result=False, preparing=True)
    if result['exitCode'] != 0 or result['timedOut']:
        error = RuntimeError('python_dependencies_install_failed')
        error.diagnostic = result['output'][-4096:]
        raise error
    # Installed libraries are read-only to later untrusted workloads. They are
    # outside /workspace, the only tree scanned/exported as candidate content.
    for directory, dirs, files in os.walk(python_site):
        for name in files + dirs:
            path = Path(directory) / name
            if path.is_symlink():
                raise ValueError('python_dependencies_install_unsafe')
            path.chmod(0o755 if path.is_dir() or path.stat().st_mode & 0o111 else 0o644)
            os.chown(path, 0, 0, follow_symlinks=False)
    os.chown(python_site, 0, 0)


def check_node_manifests():
    for name, expected in prepared_node_manifests.items():
        try:
            current = hashlib.sha256(read_bytes(name)).hexdigest()
        except FileNotFoundError:
            current = None
        if current != expected:
            raise ValueError('node_dependencies_manifest_changed')


def validate_node_dependencies(payload):
    if not isinstance(payload, dict) or payload.get('version') != 1 or any(
            not isinstance(payload.get(key), str) or not re.fullmatch('[a-f0-9]{64}', payload[key])
            for key in ('preparationId', 'sourceSha256', 'packageSha256', 'lockSha256')):
        raise ValueError('node_dependencies_payload')
    for content, digest in [('packageJson', 'packageSha256'), ('packageLock', 'lockSha256')]:
        if not isinstance(payload.get(content), str) or len(payload[content].encode()) > 1024 * 1024 or hashlib.sha256(payload[content].encode()).hexdigest() != payload[digest]:
            raise ValueError('node_dependencies_payload')
    lock = json.loads(payload['packageLock'])
    packages = payload.get('packages')
    if not isinstance(lock, dict) or lock.get('lockfileVersion') != 3 or not isinstance(lock.get('packages'), dict) or not isinstance(packages, list) or not 1 <= len(packages) <= 32 or len(lock['packages']) != len(packages) + 1:
        raise ValueError('node_dependencies_payload')
    decoded = []
    paths = set()
    total = 0
    for item in packages:
        path = item.get('path')
        digest = item.get('integrity')
        content = item.get('contentBase64')
        if not isinstance(path, str) or len(path) > 1024 or not re.fullmatch(r'(?:node_modules/(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*/)*node_modules/(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*', path) or path in paths or not isinstance(digest, str) or not re.fullmatch(r'sha512-[A-Za-z0-9+/]{86}==', digest) or not isinstance(content, str) or len(content) > ((4 * 1024 * 1024 + 2) // 3) * 4:
            raise ValueError('node_dependencies_payload')
        locked = lock['packages'].get(path)
        if not isinstance(locked, dict) or locked.get('integrity') != digest or locked.get('version') != item.get('version') or locked.get('resolved') != item.get('resolved'):
            raise ValueError('node_dependencies_payload')
        data = base64.b64decode(content, validate=True)
        total += len(data)
        if len(data) > 4 * 1024 * 1024 or total > 8 * 1024 * 1024 or base64.b64encode(data).decode() != content or 'sha512-' + base64.b64encode(hashlib.sha512(data).digest()).decode() != digest:
            raise ValueError('node_dependencies_payload')
        paths.add(path)
        decoded.append((hashlib.sha256(digest.encode()).hexdigest() + '.tgz', data))
    return decoded


def prepare_node_dependencies(payload, decoded):
    global node_site
    root = Path(tempfile.mkdtemp(prefix='deepfield-node-', dir='/tmp'))
    root.chmod(0o755)
    project = root / 'project'
    project.mkdir(mode=0o755)
    os.chown(project, 1000, 1000)
    (project / 'package.json').write_text(payload['packageJson'])
    (project / 'package-lock.json').write_text(payload['packageLock'])
    tarballs = root / 'tarballs'
    tarballs.mkdir(mode=0o755)
    for name, data in decoded:
        (tarballs / name).write_bytes(data)
    cache = root / 'cache'
    cache.mkdir(mode=0o700)
    os.chown(cache, 1000, 1000)
    # These empty files have distinct names: npm rejects loading one config file
    # at two precedence levels. Source .npmrc and credentials never enter here.
    user_config = root / 'user.npmrc'
    global_config = root / 'global.npmrc'
    user_config.touch()
    global_config.touch()
    npm = f'/usr/local/bin/npm --userconfig={user_config} --globalconfig={global_config} --cache={cache} --offline --ignore-scripts --no-audit --no-fund --update-notifier=false --progress=false --engine-strict=true'
    for index, command in enumerate([f'{npm} cache add {tarballs}/*.tgz', f'cd {project} && {npm} ci', f'cd {project} && {npm} ls --all --json']):
        result = execute(dict(command=command, timeoutSeconds=30), f'node-prepare-{index}', emit_result=False, preparing=True)
        if result['exitCode'] != 0 or result['timedOut']:
            error = RuntimeError('node_dependencies_install_failed')
            error.diagnostic = result['output'][-4096:]
            raise error
    modules, validated = check_node_installation(project, payload)
    for path, info, link in validated:
        if not link:
            path.chmod(0o755 if stat.S_ISDIR(info.st_mode) or info.st_mode & 0o111 else 0o644)
        os.chown(path, 0, 0, follow_symlinks=False)
    modules.chmod(0o755)
    os.chown(modules, 0, 0)
    # /workspace's parent is '/', so both CJS and native ESM package resolution
    # find this tree without NODE_PATH or symlinks inside the exported source.
    node_site = Path('/node_modules')
    modules.rename(node_site)


def check_node_installation(project, payload):
    modules = project / 'node_modules'
    if not modules.is_dir() or modules.is_symlink():
        raise ValueError('node_dependencies_install_failed')
    lifecycle = {'preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'}
    locked_packages = json.loads(payload['packageLock'])['packages']
    for item in payload['packages']:
        package = project / item['path'] / 'package.json'
        if package.is_symlink() or not package.is_file() or package.stat().st_size > 1024 * 1024:
            raise ValueError('node_dependencies_install_failed')
        metadata = json.loads(package.read_text())
        if metadata.get('version') != item['version'] or metadata.get('name') != item['name']:
            raise ValueError('node_dependencies_install_failed')
        # npm's tree/ls may trust lock metadata. Check actual downloaded package
        # requirements too, or a stale lock could silently omit a real edge.
        locked = locked_packages[item['path']]
        for field in ('dependencies', 'peerDependencies'):
            if metadata.get(field, {}) != locked.get(field, {}):
                error = RuntimeError('node_dependencies_install_failed')
                error.diagnostic = f"{item['name']}: installed {field} differs from the complete locked dependency tree"
                raise error
        if metadata.get('gypfile') or metadata.get('os') or metadata.get('cpu') or metadata.get('libc') or metadata.get('optionalDependencies') or metadata.get('bundledDependencies') or metadata.get('bundleDependencies') or any(value.get('optional') for value in metadata.get('peerDependenciesMeta', {}).values()) or lifecycle.intersection(metadata.get('scripts', {})):
            raise ValueError('node_dependencies_native_unsupported')
    entries = 0
    validated = []
    total = 0
    for directory, dirs, files in os.walk(modules, followlinks=False):
        for name in dirs + files:
            entries += 1
            path = Path(directory) / name
            info = path.lstat()
            if entries > 16000:
                raise ValueError('node_dependencies_install_limit')
            if path.is_symlink():
                target = path.resolve(strict=True)
                if not target.is_relative_to(modules) or not target.is_file():
                    raise ValueError('node_dependencies_install_unsafe')
                validated.append((path, info, True))
                continue
            if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)) or stat.S_ISREG(info.st_mode) and info.st_nlink != 1:
                raise ValueError('node_dependencies_install_unsafe')
            if path.name == 'binding.gyp' or path.suffix.lower() in ('.node', '.so', '.dll', '.dylib', '.exe'):
                raise ValueError('node_dependencies_native_unsupported')
            if stat.S_ISREG(info.st_mode):
                total += info.st_size
                if total > 64 * 1024 * 1024 or info.st_size > 8 * 1024 * 1024:
                    raise ValueError('node_dependencies_install_limit')
                with path.open('rb') as stream:
                    magic = stream.read(4)
                if magic.startswith((b'\x7fELF', b'MZ')) or magic in (b'\xcf\xfa\xed\xfe', b'\xfe\xed\xfa\xcf', b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xce'):
                    raise ValueError('node_dependencies_native_unsupported')
            validated.append((path, info, False))
    return modules, validated


def main():
    global prepared_requirements_hash, prepared_node_manifests
    if platform.machine() != 'aarch64' or os.getuid() != 0:
        raise RuntimeError('unsupported_guest')
    request_bytes = sys.stdin.buffer.readline(MAX_REQUEST + 1)
    if len(request_bytes) > MAX_REQUEST or not request_bytes.endswith(b'\n'):
        raise ValueError('request_frame_limit')
    request = json.loads(request_bytes)
    if request.get('version') != 1:
        raise ValueError('protocol_version')
    for key in ('runId', 'generation'):
        if not isinstance(request.get(key), str) or not 1 <= len(request[key]) <= 128:
            raise ValueError('invalid_identity')
        identity[key] = request[key]
    files = request.get('files', [])
    commands = request.get('commands', [])
    mode = request.get('mode', 'batch')
    if mode not in ('batch', 'interactive') or (mode == 'interactive' and commands):
        raise ValueError('request_mode')
    if not isinstance(files, list) or len(files) > MAX_FILES or not isinstance(commands, list) or len(commands) > 8:
        raise ValueError('request_limit')
    imported = validate_import(files)
    payload = request.get('pythonDependencies')
    dependencies = validate_python_dependencies(payload) if payload is not None else None
    node_payload = request.get('nodeDependencies')
    node_dependencies = validate_node_dependencies(node_payload) if node_payload is not None else None
    all_dependencies = (dependencies or []) + (node_dependencies or [])
    if len(all_dependencies) > 32 or sum(len(data) for _, data in all_dependencies) > 8 * 1024 * 1024:
        raise ValueError('node_dependencies_payload')
    manifest = next((data for path, data in imported if path == WORK / 'requirements.txt'), None)
    prepared_requirements_hash = hashlib.sha256(manifest).hexdigest() if manifest is not None else None
    if payload and payload['requirementsSha256'] != prepared_requirements_hash:
        raise ValueError('python_dependencies_payload')
    for name, key in [('package.json', 'packageSha256'), ('package-lock.json', 'lockSha256')]:
        data = next((data for path, data in imported if path == WORK / name), None)
        prepared_node_manifests[name] = hashlib.sha256(data).hexdigest() if data is not None else None
        if node_payload and node_payload[key] != prepared_node_manifests[name]:
            raise ValueError('node_dependencies_payload')
    setup_groups()
    WORK.mkdir(mode=0o755)
    os.chown(WORK, 1000, 1000)
    if libc.mount(b'/workspace', b'/workspace', None, 4096, None) != 0:
        raise OSError(ctypes.get_errno(), 'workspace_bind_failed')
    for path, data in imported:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('xb') as stream:
            stream.write(data)
        os.chown(path, 1000, 1000)
        parent = path.parent
        while parent != WORK:
            os.chown(parent, 1000, 1000)
            parent = parent.parent
    if payload:
        emit('dependencyPreparing', language='python', preparationId=payload['preparationId'])
        prepare_python_dependencies(payload, dependencies)
    if node_payload:
        emit('dependencyPreparing', language='node', preparationId=node_payload['preparationId'])
        prepare_node_dependencies(node_payload, node_dependencies)
    emit('ready', python=platform.python_version(), pythonPreparationId=payload['preparationId'] if payload else None, nodePreparationId=node_payload['preparationId'] if node_payload else None)
    if mode == 'interactive':
        scan_workspace()
        interactive(sys.stdin.buffer)
        scan_workspace()
    else:
        for index, command in enumerate(commands):
            execute(command, index)
    stop_group(CG / 'work')
    # Bind-remount the workspace read-only before inspecting or exporting it.
    if libc.mount(None, b'/workspace', None, 4096 | 32 | 1 | 2 | 4, None) != 0:
        raise OSError(ctypes.get_errno(), 'workspace_readonly_failed')
    if not os.statvfs(WORK).f_flag & os.ST_RDONLY:
        raise RuntimeError('workspace_not_readonly')
    probe_readonly(WORK)
    emit('quiescent')
    entries = []
    total = 0
    visited = 0
    for directory, dirs, names in os.walk(WORK, followlinks=False):
        for name in list(dirs) + names:
            path = Path(directory) / name
            visited += 1
            if visited > MAX_ENTRIES or len(str(path.relative_to(WORK))) > 4096:
                raise ValueError('export_entry_limit')
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode) or not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)) or (stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
                raise ValueError('unsafe_export_entry')
            if stat.S_ISDIR(info.st_mode):
                continue
            total += info.st_size
            if info.st_size > MAX_FILE or total > MAX_BYTES or len(entries) >= MAX_FILES:
                raise ValueError('export_limit')
            digest = hashlib.sha256()
            with path.open('rb') as stream:
                while chunk := stream.read(65536):
                    digest.update(chunk)
            entries.append({'path':str(path.relative_to(WORK)), 'type':'file', 'bytes':info.st_size, 'sha256':digest.hexdigest()})
    emit('manifest', files=entries)
    for index, entry in enumerate(entries):
        with (WORK / entry['path']).open('rb') as stream:
            while chunk := stream.read(65536):
                emit('data', index=index, data=base64.b64encode(chunk).decode('ascii'))
        emit('fileEnd', index=index)
    emit('exportEnd')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Fatal errors never emit exportEnd. Host stops the VM; receipt stays failed.
        emit('error', error=type(error).__name__, message=str(error)[:500], diagnostic=getattr(error, 'diagnostic', '')[:4096])
        raise SystemExit(1)
