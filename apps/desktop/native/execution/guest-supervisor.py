"""Stage-0 guest supervisor. Linux ARM64 only; no host paths or credentials.

A single bounded request exercises import -> commands -> quiesce -> read-only
export. This is a developer prototype, not yet a public Coding RPC service.
Invoke with the trusted interpreter's -I -S flags and clean environment.
"""
import base64
import ctypes
import codecs
import errno
import hashlib
import json
import os
from pathlib import Path
import platform
import resource
import re
import selectors
import shutil
import stat
import subprocess
import sys
import time
import tempfile
import unicodedata
import uuid

LEGACY_TEXT_BYTES = 1024 * 1024
LEGACY_WORKSPACE_BYTES = 8 * 1024 * 1024
PAGE_BYTES = 50 * 1024
PAGE_FILE_BYTES = 64 * 1024 * 1024
SEARCH_PAGE_BYTES = 4 * 1024 * 1024

MAX_REQUEST = 32 * 1024 * 1024
WORKSPACE_POLICY_VERSION = 2
MAX_FILES = 20000
MAX_ENTRIES = 30000
MAX_BYTES = 256 * 1024 * 1024
MAX_OUTPUT = 64 * 1024
MAX_FILE = 64 * 1024 * 1024
MAX_OPERATION_FRAME = 32 * 1024 * 1024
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


def verify_coding_toolchain(path='/usr/local/bin:/usr/bin:/bin', shell='/bin/sh'):
    """Check host-provided tools before importing source or running task code.

    The paths are supplied by the backend, never by project content. The
    functional check catches wrong architecture/loaders as well as missing rg.
    """
    names = ('cat', 'find', 'grep', 'head', 'ls', 'sed', 'rg')
    commands = {}
    for name in names:
        commands[name] = shutil.which(name, path=path)
        if commands[name] is None:
            raise RuntimeError('coding_toolchain_missing:' + name)
    environment = {'PATH': path, 'LANG': 'C.UTF-8'}

    def probe(name, args, text='', expected_code=0):
        try:
            result = subprocess.run(args, input=text, text=True, encoding='utf-8',
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=3,
                cwd='/tmp', env=environment, close_fds=True)
            if result.returncode != expected_code:
                raise RuntimeError('coding_toolchain_unusable:' + name)
            return result.stdout
        except (OSError, subprocess.TimeoutExpired, UnicodeError) as error:
            raise RuntimeError('coding_toolchain_unusable:' + name) from error

    version = probe('rg', [commands['rg'], '--version']).splitlines()
    if not version or not re.match(r'^ripgrep 14\.1\.1(?:\s|$)', version[0]):
        raise RuntimeError('coding_toolchain_version:rg')
    found = probe('rg', [commands['rg'], '--no-config', '-n', '--color=never',
        '-e', '^deepfield_工具$'], 'other\ndeepfield_工具\n')
    if found != '2:deepfield_工具\n':
        raise RuntimeError('coding_toolchain_unusable:rg')
    probe('shell', [shell, '-o', 'pipefail', '-c', 'false | true'], expected_code=1)
    return dict(version=1, rg='14.1.1', commands=list(names))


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
    environment = {'PATH':'/usr/local/bin:/usr/bin:/bin', 'HOME':'/tmp' if preparing else '/workspace', 'TMPDIR':'/tmp', 'LANG':'C.UTF-8'}
    if python_site and not preparing:
        environment.update(PATH=str(python_site / 'bin') + ':' + environment['PATH'], PYTHONPATH=str(python_site))
    if node_site and not preparing:
        environment['PATH'] = str(node_site / '.bin') + ':' + environment['PATH']
    process = subprocess.Popen(['/bin/sh', '-o', 'pipefail', '-c', command['command']], cwd=Path('/tmp') if preparing else WORK,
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



baseline_links = {}
baseline_entries = None


def link_inventory(entries):
    return {row['path']: row.get('target') for row in entries if row.get('kind') == 'symlink'}


def validate_links(entries, baseline=None):
    names = {row['path']: row for row in entries}
    protected = {'.git', '.hg', '.svn', '.ssh', '.aws', '.azure', '.gnupg', '.config', '.codex', '.claude', '.gemini', '.kube', '.docker', '.npmrc', '.pypirc', '.netrc', '.envrc', '.gitconfig', '.git-credentials', '.ds_store', 'secrets.json', 'node_modules', '.venv', 'venv', '.pnpm-store', 'deepfield.sqlite', 'deepfield.sqlite-wal', 'deepfield.sqlite-shm', 'trace.sqlite', 'trace.sqlite-wal', 'trace.sqlite-shm', 'trace-content.sqlite', 'trace-content.sqlite-wal', 'trace-content.sqlite-shm'}
    graph = {'': set()}
    graph.update({row['path']: set() for row in entries if row['kind'] == 'directory'})
    def parent(path):
        return path.rsplit('/', 1)[0] if '/' in path else ''
    for row in entries:
        if row['kind'] == 'directory':
            graph[parent(row['path'])].add(row['path'])
    for link in entries:
        if link.get('kind') != 'symlink':
            continue
        pending, resolved, hops = link['path'].split('/'), [], 0
        while pending:
            part = pending.pop(0)
            if part == '.':
                continue
            if part == '..':
                if not resolved:
                    raise ValueError('unsafe_workspace_entry')
                resolved.pop()
                continue
            lower = part.lower()
            if not part or lower in protected or lower == '.env' or lower.startswith('.env.') or re.search(r'\.(pem|key|p12|pfx)$', lower):
                raise ValueError('unsafe_workspace_entry')
            row = names.get('/'.join(resolved + [part]))
            if row is None:
                raise ValueError('unsafe_workspace_entry')
            if row.get('kind') == 'symlink':
                hops += 1
                target = row.get('target')
                if hops > 40 or not isinstance(target, str) or not target or len(target.encode()) > 4096 or target.startswith('/') or re.search(r'[\\\x00-\x1f\x7f:]', target):
                    raise ValueError('unsafe_workspace_entry')
                parts = target.split('/')
                if len(parts) > 128 or any(not p or len(p.encode()) > 255 for p in parts):
                    raise ValueError('unsafe_workspace_entry')
                pending = parts + pending
            else:
                if pending and row.get('kind') != 'directory':
                    raise ValueError('unsafe_workspace_entry')
                resolved.append(part)
        if not resolved:
            raise ValueError('unsafe_workspace_entry')
        target = '/'.join(resolved)
        if names[target]['kind'] == 'directory':
            graph[parent(link['path'])].add(target)
    degrees = dict.fromkeys(graph, 0)
    for children in graph.values():
        for child in children:
            degrees[child] += 1
    queue = [name for name, degree in degrees.items() if degree == 0]
    index = 0
    while index < len(queue):
        for child in graph[queue[index]]:
            degrees[child] -= 1
            if degrees[child] == 0:
                queue.append(child)
        index += 1
    if len(queue) != len(graph):
        raise ValueError('unsafe_workspace_entry')
    if baseline is not None and link_inventory(entries) != baseline:
        raise ValueError('unsafe_workspace_entry')


def digest_row(row):
    return [row['path'], row['kind'], row['mode'], row['bytes'], row.get('target') if row['kind'] == 'symlink' else row.get('sha256')]


def install_links(entries, root):
    for row in entries:
        if row['kind'] == 'symlink':
            os.symlink(row['target'], root / row['path'])
            if os.getuid() == 0:
                os.chown(root / row['path'], 1000, 1000, follow_symlinks=False)

def scan_workspace(final_delivery=False):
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
            if info.st_dev != WORK.lstat().st_dev or (final_delivery and info.st_mode & 0o7000):
                raise ValueError('unsafe_workspace_entry')
            if stat.S_ISLNK(info.st_mode):
                entries.append(dict(path=relative, kind='symlink', bytes=0, target=os.readlink(path)))
                continue
            if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)) or (stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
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
    if final_delivery:
        if baseline_entries is None:
            raise ValueError('delivery_baseline_missing')
        original = {unicodedata.normalize('NFC', row['path']).lower(): row for row in baseline_entries}
        for row in entries:
            old = original.get(unicodedata.normalize('NFC', row['path']).lower())
            if old is not None and (old['path'] != row['path'] or old['kind'] != row['kind']):
                raise ValueError('unsafe_workspace_entry')
        projection = [row for row in entries if row['kind'] != 'symlink' or row['path'] in baseline_links]
        validate_links(projection, baseline_links)
    else:
        validate_links(entries, baseline_links)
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
            if info.st_size > LEGACY_TEXT_BYTES:
                raise ValueError('file_limit')
            data = bytearray()
            while chunk := os.read(descriptor, min(65536, LEGACY_TEXT_BYTES + 1 - len(data))):
                data.extend(chunk)
                if len(data) > LEGACY_TEXT_BYTES:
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
        if row['bytes'] > LEGACY_TEXT_BYTES:
            index += 1
            scanned += 1
            truncated = True
            continue
        if size + row['bytes'] > 4 * LEGACY_TEXT_BYTES:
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


def page_cursor(value):
    return base64.urlsafe_b64encode(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()).decode().rstrip('=')


def parse_page_cursor(value, prefix):
    if value is None:
        return None
    if not isinstance(value, str) or not 1 <= len(value) <= 32768:
        raise ValueError('invalid_cursor')
    try:
        raw = base64.b64decode(value + '=' * (-len(value) % 4), altchars=b'-_', validate=True)
        if base64.urlsafe_b64encode(raw).decode().rstrip('=') != value:
            raise ValueError('invalid_cursor')
        row = json.loads(raw)
    except (ValueError, UnicodeError):
        raise ValueError('invalid_cursor') from None
    if not isinstance(row, list) or row[:len(prefix)] != prefix:
        raise ValueError('invalid_cursor')
    return row


def page_options(options, maximum=2000, lines=True):
    offset, limit = options.get('offset', 1 if lines else 0), options.get('limit', maximum)
    if type(offset) is not int or not (1 if lines else 0) <= offset <= (PAGE_FILE_BYTES + 1 if lines else 50000) or type(limit) is not int or not 1 <= limit <= maximum or ('cursor' in options and 'offset' in options):
        raise ValueError('invalid_cursor')
    return offset, limit


def page_scan(value, start_byte=None, start_line=1, byte_limit=PAGE_BYTES, line_limit=None):
    parent, name = parent_descriptor(value)
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    finally:
        os.close(parent)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise ValueError('unsafe_workspace_entry')
        if before.st_size > PAGE_FILE_BYTES:
            raise ValueError('file_limit')
        digest = hashlib.sha256()
        decoder = codecs.getincrementaldecoder('utf-8')('strict')
        pieces, kept = [], 0
        total, line, previous = 0, 1, None
        start, first_line, fragment = None, start_line, False
        finished, binary, kept_lines = False, False, 0
        while chunk := os.read(fd, 65536):
            digest.update(chunk)
            if b'\0' in chunk:
                binary = True
            if not binary:
                try:
                    decoder.decode(chunk, final=False)
                except UnicodeDecodeError:
                    binary = True
            begin = 0
            if start is None:
                if start_byte is not None:
                    if total <= start_byte < total + len(chunk):
                        begin = start_byte - total
                    else:
                        begin = None
                elif line >= start_line:
                    begin = 0
                else:
                    remaining, begin = start_line - line, 0
                    while remaining:
                        found = chunk.find(b'\n', begin)
                        if found < 0:
                            begin = None
                            break
                        begin = found + 1
                        remaining -= 1
                if begin is not None:
                    if begin < len(chunk) and chunk[begin] & 0xc0 == 0x80 and not binary:
                        raise ValueError('invalid_cursor')
                    start = total + begin
                    first_line = line + chunk[:begin].count(b'\n')
                    fragment = start > 0 and (chunk[begin - 1] if begin else previous) != 10
            if start is not None and not finished:
                begin = max(0, start - total)
                data = chunk[begin:begin + byte_limit + 3 - kept]
                if line_limit is not None:
                    remaining, end = line_limit - kept_lines, 0
                    while remaining > 0:
                        found = data.find(b'\n', end)
                        if found < 0:
                            break
                        end = found + 1
                        remaining -= 1
                    if remaining == 0:
                        data = data[:end]
                        finished = True
                pieces.append(data)
                kept += len(data)
                kept_lines += data.count(b'\n')
                if kept >= byte_limit + 3:
                    finished = True
            total += len(chunk)
            line += chunk.count(b'\n')
            previous = chunk[-1]
            if total > PAGE_FILE_BYTES:
                raise ValueError('file_limit')
        if not binary:
            try:
                decoder.decode(b'', final=True)
            except UnicodeDecodeError:
                binary = True
        after = os.fstat(fd)
        fields = lambda row: (row.st_dev, row.st_ino, row.st_size, row.st_mtime_ns, row.st_ctime_ns, row.st_nlink)
        if fields(before) != fields(after) or total != before.st_size:
            raise ValueError('version_conflict')
        if start_byte is not None and (start_byte > total or (start is None and start_byte != total)):
            raise ValueError('invalid_cursor')
        if start is None:
            start, first_line = total, line if start_byte is not None else start_line
        data = b''.join(pieces)
        end = min(len(data), byte_limit)
        while 0 < end < len(data) and data[end] & 0xc0 == 0x80:
            end -= 1
        data = data[:end]
        return dict(version=digest.hexdigest(), binary=binary, data=data, start=start, startLine=first_line,
            endLine=first_line + data.count(b'\n') - (1 if data.endswith(b'\n') else 0), fragment=fragment,
            end=start + len(data), bytes=total)
    finally:
        os.close(fd)


def read_page(value, options):
    checked_path(value)
    offset, limit = page_options(options)
    cursor = parse_page_cursor(options.get('cursor'), ['read-v1', value])
    if cursor and (len(cursor) != 4 or not isinstance(cursor[2], str) or type(cursor[3]) is not int or not 0 <= cursor[3] <= PAGE_FILE_BYTES):
        raise ValueError('invalid_cursor')
    item = page_scan(value, start_byte=cursor[3] if cursor else None, start_line=offset, line_limit=limit)
    if cursor and cursor[2] != item['version']:
        raise ValueError('version_conflict')
    if item['binary']:
        return dict(kind='binary', path=value, version=item['version'], bytes=item['bytes'])
    eof = item['end'] == item['bytes']
    if not eof and not item['data']:
        raise ValueError('invalid_cursor')
    return dict(kind='text', path=value, version=item['version'], bytes=item['bytes'], text=item['data'].decode(),
        startByte=item['start'], endByte=item['end'], startLine=item['startLine'], endLine=item['endLine'],
        fragment=item['fragment'] or (not eof and not item['data'].endswith(b'\n')), eof=eof,
        **({'nextCursor': page_cursor(['read-v1', value, item['version'], item['end']])} if not eof else {}))


def page_catalog():
    rows, names = [], set()
    for directory, dirs, files in os.walk(WORK, followlinks=False):
        for name in dirs + files:
            path = Path(directory) / name
            relative = str(path.relative_to(WORK))
            checked_path(relative)
            key = unicodedata.normalize('NFC', relative).lower()
            if key in names or len(rows) >= MAX_ENTRIES or any(len(part.encode()) > 255 or part.endswith(('.', ' ')) for part in relative.split('/')):
                raise ValueError('unsafe_workspace_entry')
            names.add(key)
            info = path.lstat()
            if info.st_dev != WORK.lstat().st_dev:
                raise ValueError('unsafe_workspace_entry')
            if stat.S_ISLNK(info.st_mode):
                rows.append(dict(path=relative, kind='symlink', bytes=0, target=os.readlink(path), _stamp=[info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns]))
                continue
            if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)) or (stat.S_ISREG(info.st_mode) and info.st_nlink != 1):
                raise ValueError('unsafe_workspace_entry')
            rows.append(dict(path=relative, kind='directory' if stat.S_ISDIR(info.st_mode) else 'file', bytes=0 if stat.S_ISDIR(info.st_mode) else info.st_size,
                _stamp=[info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns]))
    validate_links(rows, baseline_links)
    return sorted(rows, key=lambda row: row['path'].encode())


def list_page(value, options):
    offset, limit = page_options(options, 200, False)
    key = '' if value in ('', '.') else value
    if key:
        checked_path(key)
    catalog = page_catalog()
    if key and not any(row['path'] == key and row['kind'] == 'directory' for row in catalog):
        raise ValueError('directory_not_found')
    prefix = key + '/' if key else ''
    entries = [{k: row[k] for k in ('path', 'kind', 'bytes', 'target') if k in row} for row in catalog if row['path'].startswith(prefix) and '/' not in row['path'][len(prefix):]]
    version = hashlib.sha256(transfer_json(entries)).hexdigest()
    cursor = parse_page_cursor(options.get('cursor'), ['list-v1', key])
    if cursor and (len(cursor) != 4 or cursor[2] != version or type(cursor[3]) is not int):
        raise ValueError('version_conflict')
    start = cursor[3] if cursor else offset
    if not 0 <= start <= len(entries):
        raise ValueError('invalid_cursor')
    page, size = [], 2
    for row in entries[start:start + limit]:
        extra = len(transfer_json(row)) + (1 if page else 0)
        if size + extra > PAGE_BYTES:
            break
        page.append(row)
        size += extra
    following = start + len(page)
    return dict(entries=page, version=version, complete=following == len(entries),
        **({'nextCursor': page_cursor(['list-v1', key, version, following])} if following < len(entries) else {}))


def search_page(value, query, options):
    offset, limit = page_options(options, 200, False)
    if not isinstance(query, str) or not 1 <= len(query) <= 200:
        raise ValueError('invalid_search')
    key = '' if value in ('', '.') else value
    if key:
        checked_path(key)
    catalog = page_catalog()
    if key and not any(row['path'] == key for row in catalog):
        raise ValueError('file_not_found')
    files = [row for row in catalog if row['kind'] == 'file' and (not key or row['path'] == key or row['path'].startswith(key + '/'))]
    scope = hashlib.sha256(transfer_json(files)).hexdigest()
    cursor = parse_page_cursor(options.get('cursor'), ['search-v1', key, query])
    if cursor and (len(cursor) != 7 or cursor[3] != scope or type(cursor[4]) is not int or type(cursor[5]) is not int or not isinstance(cursor[6], str)):
        raise ValueError('version_conflict')
    index, position = (cursor[4], cursor[5]) if cursor else (offset, 0)
    if not 0 <= index <= len(files) or not 0 <= position <= PAGE_FILE_BYTES or (index == len(files) and position):
        raise ValueError('invalid_cursor')
    matches, uncovered = [], []
    scanned, hashed, visited, output = 0, 0, 0, 0
    following = None
    needle = query.encode()
    def record(path, reason):
        known = next((row for row in uncovered if row['reason'] == reason), None)
        if known:
            known['count'] += 1
            if known['path'] != path:
                known['path'] = key
        else:
            uncovered.append(dict(path=path, reason=reason, count=1))
    while index < len(files) and visited < 200 and scanned < SEARCH_PAGE_BYTES:
        row = files[index]
        if row['bytes'] > PAGE_FILE_BYTES:
            record(row['path'], 'size')
            index += 1
            position = 0
            visited += 1
            continue
        item = page_scan(row['path'], start_byte=position, byte_limit=SEARCH_PAGE_BYTES - scanned)
        if cursor and index == cursor[4] and cursor[6] and cursor[6] != item['version']:
            raise ValueError('version_conflict')
        scanned += len(item['data'])
        hashed += item['bytes']
        visited += 1
        if item['binary']:
            record(row['path'], 'binary')
            index += 1
            position = 0
            continue
        data, start, counted, line, stop = item['data'], 0, 0, item['startLine'], None
        while True:
            hit = data.find(needle, start)
            if hit < 0:
                break
            line += data[counted:hit].count(b'\n')
            counted = hit
            left = max(data.rfind(b'\n', 0, hit) + 1, hit - 256)
            while left and data[left] & 0xc0 == 0x80:
                left -= 1
            line_end = data.find(b'\n', hit + len(needle))
            line_end = len(data) if line_end < 0 else line_end
            right = min(line_end, hit + len(needle) + 4000)
            while right and right < len(data) and data[right] & 0xc0 == 0x80:
                right -= 1
            excerpt = data[left:right].decode()
            text = excerpt[:1000]
            result = dict(path=row['path'], line=line, text=text, byteOffset=item['start'] + hit, version=item['version'], readCursor=page_cursor(['read-v1', row['path'], item['version'], item['start'] + left]))
            size = len(transfer_json(result))
            if len(matches) >= limit or output + size > PAGE_BYTES:
                stop = hit
                break
            matches.append(result)
            output += size
            if left > data.rfind(b'\n', 0, hit) + 1 or right < line_end or len(excerpt) > 1000:
                record(row['path'], 'match_excerpt')
            start = hit + len(needle)
        if stop is not None:
            following = page_cursor(['search-v1', key, query, scope, index, item['start'] + stop, item['version']])
            break
        if item['end'] < row['bytes']:
            # Only starts in this tail can cross the window. Round forward to
            # avoid returning a completed UTF-8 match from the previous page.
            resume = max(0, len(data) - max(0, len(needle) - 1))
            while resume < len(data) and data[resume] & 0xc0 == 0x80:
                resume += 1
            following = page_cursor(['search-v1', key, query, scope, index, item['start'] + resume, item['version']])
            break
        index += 1
        position = 0
    if following is None and index < len(files):
        following = page_cursor(['search-v1', key, query, scope, index, 0, ''])
    if following:
        uncovered.append(dict(path=key, reason='budget'))
    return dict(matches=matches, scannedBytes=scanned, hashedBytes=hashed, scannedFiles=visited,
        complete=not following and not any(row['reason'] != 'match_excerpt' for row in uncovered), uncovered=uncovered,
        **({'nextCursor': following} if following else {}))


def write_file(value, content, expected):
    checked_path(value)
    if not isinstance(content, str) or len(content) > ((LEGACY_TEXT_BYTES + 2) // 3) * 4:
        raise ValueError('file_limit')
    try:
        data = base64.b64decode(content, validate=True)
    except Exception:
        raise ValueError('invalid_content') from None
    if len(data) > LEGACY_TEXT_BYTES:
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


# These operations run only behind interactive()'s workload/queue barrier.
TRANSACTIONS = Path('/var/lib/deepfield-transactions')


def tree_digest(entries):
    rows = [digest_row(row)
            for row in sorted(entries, key=lambda row: row['path'].encode('utf-8'))]
    return hashlib.sha256(json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def workspace_checkpoint(revision, contents=True):
    entries = []
    for item in scan_workspace():
        path = checked_path(item['path'])
        info = path.lstat()
        if info.st_mode & 0o7000:
            raise ValueError('unsafe_workspace_entry')
        row = dict(item, mode=0o777 if item['kind'] == 'symlink' else info.st_mode & 0o777)
        if item['kind'] == 'file':
            if contents:
                data = read_bytes(item['path'])
                row.update(sha256=hashlib.sha256(data).hexdigest(), contentBase64=base64.b64encode(data).decode('ascii'))
            else:
                row['sha256'] = cache_workspace_file(item['path'])
        entries.append(row)
    return dict(revision=revision, digest=tree_digest(entries), entries=entries)



def final_delivery_checkpoint(revision, operation_id):
    """A final-only safe projection; excluded link targets remain opaque data."""
    runtime = []
    projection = []
    for item in scan_workspace(final_delivery=True):
        info = checked_path(item['path']).lstat()
        row = dict(item, mode=0o777 if item['kind'] == 'symlink' else info.st_mode & 0o777)
        if row['kind'] == 'symlink' and row['path'] not in baseline_links:
            if len(row['target'].encode('utf-8')) > 4096:
                raise ValueError('unsafe_workspace_entry')
        runtime.append(row)
    runtime.sort(key=lambda row: row['path'].encode('utf-8'))
    encoded = json.dumps(runtime, ensure_ascii=False, separators=(',', ':')).encode()
    if len(encoded) > MAX_MANIFEST:
        raise ValueError('workspace_manifest_limit')
    for row in runtime:
        if row['kind'] == 'symlink' and row['path'] not in baseline_links:
            continue
        projected = dict(row)
        if row['kind'] == 'file':
            projected['sha256'] = cache_workspace_file(row['path'])
        projection.append(projected)
    snapshot = dict(revision=revision, digest=tree_digest(projection), entries=projection)
    receipt = dict(version=1, **identity, operationId=operation_id, revision=revision,
                   baselineDigest=tree_digest(baseline_entries), projectionDigest=snapshot['digest'],
                   metadataDigest=hashlib.sha256(encoded).hexdigest(), entries=runtime)
    return snapshot, receipt


def send_delivery_receipt(receipt):
    entries = receipt['entries']
    metadata = {key: value for key, value in receipt.items() if key != 'entries'}
    def send(kind, **values):
        print(json.dumps(dict(identity, kind=kind, **values), ensure_ascii=False, separators=(',', ':')), flush=True)
    send('deliveryBegin', **metadata, entryCount=len(entries), manifestBytes=len(json.dumps(entries, ensure_ascii=False, separators=(',', ':')).encode()))
    offset = 0
    while offset < len(entries):
        page = []
        size = 2
        while offset + len(page) < len(entries) and len(page) < 256:
            row = entries[offset + len(page)]
            extra = len(json.dumps(row, ensure_ascii=False, separators=(',', ':')).encode()) + bool(page)
            if size + extra > MAX_MANIFEST_PAGE:
                break
            page.append(row)
            size += extra
        if not page:
            raise ValueError('workspace_manifest_limit')
        send('deliveryPage', operationId=receipt['operationId'], offset=offset, entries=page)
        offset += len(page)
    send('deliveryEnd', operationId=receipt['operationId'])


def validate_tree(entries):
    if not isinstance(entries, list) or len(entries) > MAX_ENTRIES:
        raise ValueError('workspace_limit')
    names = {}
    files = []
    for row in entries:
        if not isinstance(row, dict):
            raise ValueError('invalid_content')
        path = row.get('path')
        checked_path(path)
        parts = path.split('/')
        if any(len(part.encode()) > 255 or part.endswith(('.', ' ')) for part in parts):
            raise ValueError('invalid_path')
        key = unicodedata.normalize('NFC', path).lower()
        mode = row.get('mode')
        if key in names or type(mode) is not int or not 0 <= mode <= 0o777:
            raise ValueError('unsafe_workspace_entry')
        names[key] = row
        if row.get('kind') == 'file':
            files.append(row)
        elif row.get('kind') == 'symlink':
            if mode != 0o777 or row.get('bytes') != 0 or 'contentBase64' in row or 'sha256' in row:
                raise ValueError('invalid_content')
        elif row.get('kind') != 'directory' or row.get('bytes') != 0 or 'contentBase64' in row or 'sha256' in row:
            raise ValueError('invalid_content')
    decoded = validate_import(files)
    for row, (_, data) in zip(files, decoded):
        if type(row.get('bytes')) is not int or row['bytes'] != len(data) or row.get('sha256') != hashlib.sha256(data).hexdigest():
            raise ValueError('invalid_content')
    for row in entries:
        parts = row['path'].split('/')
        for index in range(1, len(parts)):
            prefix = '/'.join(parts[:index])
            ancestor = names.get(unicodedata.normalize('NFC', prefix).lower())
            if not ancestor or ancestor['kind'] != 'directory' or ancestor['path'] != prefix:
                raise ValueError('unsafe_workspace_entry')
    validate_links(entries, baseline_links)
    return entries


def _stage_tree(entries, destination):
    destination.mkdir(mode=0o700)
    for index, row in enumerate(entries):
        if row['kind'] != 'file':
            continue
        with (destination / str(index)).open('xb') as stream:
            if 'contentBase64' in row:
                stream.write(base64.b64decode(row['contentBase64'], validate=True))
            else:
                with verified_object(row).open('rb') as source:
                    shutil.copyfileobj(source, stream, 65536)
            stream.flush()
            os.fsync(stream.fileno())


def _install_tree(entries, source):
    # No workload or old workload FD survives the admission barrier. WORK is
    # an existing bind mount: keep that mount and its root inode in place.
    for child in WORK.iterdir():
        if child.is_dir() and not child.is_symlink():
            shutil.rmtree(child)
        else:
            child.unlink()
    directories = sorted((row for row in entries if row['kind'] == 'directory'), key=lambda row: row['path'].count('/'))
    for row in directories:
        checked_path(row['path']).mkdir(mode=0o700)
    for index, row in enumerate(entries):
        if row['kind'] != 'file':
            continue
        target = checked_path(row['path'])
        temporary = target.parent / ('.deepfield-integrate-' + uuid.uuid4().hex)
        with temporary.open('xb') as output, (source / str(index)).open('rb') as content:
            shutil.copyfileobj(content, output)
        if os.getuid() == 0:
            os.chown(temporary, 1000, 1000)
        os.chmod(temporary, row['mode'])
        with temporary.open('rb') as stream:
            os.fsync(stream.fileno())
        os.replace(temporary, target)
    install_links(entries, WORK)
    for row in reversed(directories):
        target = checked_path(row['path'])
        if os.getuid() == 0:
            os.chown(target, 1000, 1000)
        os.chmod(target, row['mode'])
    descriptor = os.open(WORK, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def import_workspace_tree(value):
    if not isinstance(value, dict):
        raise ValueError('invalid_content')
    # Initial tree carries metadata only; source bytes travel once in files.
    # Bind each metadata hash to the bytes already imported by the normal path.
    actual = {row['path']: row for row in workspace_checkpoint(0)['entries'] if row['kind'] == 'file'}
    metadata = value.get('entries')
    if not isinstance(metadata, list) or any(not isinstance(row, dict) for row in metadata):
        raise ValueError('invalid_content')
    entries = validate_tree([dict(row, contentBase64=actual.get(row.get('path'), {}).get('contentBase64'))
                             if row.get('kind') == 'file' else row for row in metadata])
    if value.get('digest') != tree_digest(entries):
        raise ValueError('invalid_content')
    expected = {row['path']: row for row in entries if row['kind'] == 'file'}
    if expected.keys() != actual.keys() or any(expected[key]['sha256'] != actual[key]['sha256'] for key in expected):
        raise ValueError('invalid_content')
    for row in sorted(entries, key=lambda row: row['path'].count('/')):
        path = checked_path(row['path'])
        if row['kind'] == 'directory':
            path.mkdir(mode=0o700, exist_ok=True)
        if os.getuid() == 0:
            os.chown(path, 1000, 1000)
        os.chmod(path, row['mode'])
    if workspace_checkpoint(0)['digest'] != value['digest']:
        raise ValueError('invalid_content')


def integrate_workspace(request, revision):
    before = workspace_checkpoint(revision)
    if type(request.get('expectedRevision')) is not int or request['expectedRevision'] != revision or request.get('expectedDigest') != before['digest']:
        raise ValueError('version_conflict')
    entries = validate_tree(request.get('entries'))
    current = {row['path']: row for row in before['entries']}
    desired = {row['path']: row for row in entries}
    for name in ('requirements.txt', 'package.json', 'package-lock.json'):
        if current.get(name) != desired.get(name):
            raise ValueError('dependency_manifest_changed')
    # Integration preserves existing modes. New executable grants remain with
    # the original user-facing candidate policy, never an internal child merge.
    for row in entries:
        previous = current.get(row['path'])
        if previous and (row['kind'] != previous['kind'] or row['mode'] != previous['mode']):
            raise ValueError('unsafe_workspace_entry')
        if not previous and row['kind'] == 'file' and row['mode'] & 0o111:
            raise ValueError('unsafe_workspace_entry')
    TRANSACTIONS.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = TRANSACTIONS.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError('transaction_storage_unsafe')
    with tempfile.TemporaryDirectory(dir=TRANSACTIONS) as temporary:
        root = Path(temporary)
        _stage_tree(before['entries'], root / 'undo')
        _stage_tree(entries, root / 'next')
        try:
            _install_tree(entries, root / 'next')
            after = workspace_checkpoint(revision + 1)
            if after['digest'] != tree_digest(entries):
                raise RuntimeError('integration_verification_failed')
        except Exception:
            try:
                _install_tree(before['entries'], root / 'undo')
                if workspace_checkpoint(revision)['digest'] != before['digest']:
                    raise RuntimeError('rollback_verification_failed')
            except Exception as error:
                raise RuntimeError('integration_unconfirmed') from error
            return dict(outcome='rolled_back', revision=revision, digest=before['digest'], error='integration_failed')
    return dict(outcome='committed', revision=revision + 1, digest=after['digest'])


SAFE_OPERATION_ERRORS = {'invalid_path', 'file_limit', 'workspace_limit', 'unsafe_workspace_entry',
    'version_conflict', 'invalid_content', 'binary_file', 'directory_not_found', 'file_not_found', 'invalid_cursor', 'invalid_search', 'invalid_command', 'invalid_timeout', 'command_limit', 'python_dependencies_manifest_changed', 'node_dependencies_manifest_changed', 'dependency_manifest_changed', 'workspace_guest_space'}


def interactive(stream, streamed=False):
    revision = 0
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
            return operation_id, revision
        try:
            if operation == 'read':
                result = read_file(request.get('path'))
            elif operation == 'read_page':
                result = read_page(request.get('path'), request)
            elif operation == 'list_page':
                result = list_page(request.get('path'), request)
            elif operation == 'search_page':
                result = search_page(request.get('path'), request.get('query'), request)
            elif operation == 'list':
                result = list_files(request.get('path'))
            elif operation == 'search':
                result = search_files(request.get('path'), request.get('query'), request.get('offset', 0), request.get('limit', 100))
            elif operation == 'write':
                if 'expectedVersion' not in request:
                    raise ValueError('version_conflict')
                result = write_file(request.get('path'), request.get('contentBase64'), request['expectedVersion'])
            elif operation == 'checkpoint':
                if streamed:
                    result = workspace_checkpoint(revision, contents=False)
                    send_workspace(stream, result, operation_id)
                    result = dict(revision=result['revision'], digest=result['digest'])
                else:
                    result = workspace_checkpoint(revision)
            elif operation == 'integrate':
                result = integrate_streamed_workspace(stream, request, revision) if streamed else integrate_workspace(request, revision)
                revision = result['revision']
            elif operation == 'exec':
                if commands >= 40:
                    raise ValueError('command_limit')
                result = execute(request, commands, emit_result=False)
                commands += 1
            else:
                raise ValueError('operation_type')
            if operation in ('write', 'exec'):
                revision += 1
            emit('operation', version=1, sequence=sequence, operationId=operation_id, ok=True, result=result)
        except (ValueError, FileNotFoundError, FileExistsError, NotADirectoryError, IsADirectoryError, PermissionError) as error:
            # Unexpected filesystem failures during a mutation may occur after
            # a partial staging write. They cannot claim a definite rejection.
            if operation in ('write', 'integrate') and not isinstance(error, ValueError):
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
    if not isinstance(files, list) or len(files) > 1000:
        raise ValueError('import_limit')
    total = 0
    decoded = []
    entries = {}
    file_paths = set()
    for item in files:
        path = checked_path(item['path'])
        value = item['path']
        content = item['contentBase64']
        if not isinstance(content, str) or len(content) > ((LEGACY_TEXT_BYTES + 2) // 3) * 4:
            raise ValueError('file_limit')
        data = base64.b64decode(content, validate=True)
        if len(data) > LEGACY_TEXT_BYTES:
            raise ValueError('file_limit')
        if base64.b64encode(data).decode('ascii') != content:
            raise ValueError('invalid_content')
        total += len(data)
        if total > LEGACY_WORKSPACE_BYTES:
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
            if len(entries) > 8192:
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


# Source bodies are streamed independently from the bounded dependency request.
MAX_TRANSFER_FRAME = 1024 * 1024
MAX_MANIFEST = 16 * 1024 * 1024
MAX_MANIFEST_PAGE = 512 * 1024
MAX_CHUNK = 256 * 1024


def transfer_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def transfer_manifest(entries, begin):
    if len(entries) != begin['entryCount'] or len(transfer_json(entries)) != begin['manifestBytes']:
        raise ValueError('workspace_manifest_length')
    names = {}
    total = files = 0
    previous = None
    for row in entries:
        if not isinstance(row, dict) or set(row) - {'path', 'kind', 'mode', 'bytes', 'sha256', 'target'}:
            raise ValueError('workspace_manifest_entry')
        path = row.get('path')
        checked_path(path)
        encoded = path.encode('utf-8')
        if previous is not None and encoded <= previous:
            raise ValueError('unsafe_workspace_entry')
        previous = encoded
        key = unicodedata.normalize('NFC', path).lower()
        if key in names or any(len(p.encode('utf-8')) > 255 or p.endswith(('.', ' ')) for p in path.split('/')):
            raise ValueError('unsafe_workspace_entry')
        names[key] = row
        if type(row.get('mode')) is not int or not 0 <= row['mode'] <= 0o777 or type(row.get('bytes')) is not int or row['bytes'] < 0:
            raise ValueError('workspace_manifest_entry')
        if row.get('kind') != 'symlink' and 'target' in row:
            raise ValueError('workspace_manifest_entry')
        if row.get('kind') == 'file':
            if row['bytes'] > MAX_FILE or not isinstance(row.get('sha256'), str) or not re.fullmatch('[0-9a-f]{64}', row['sha256']):
                raise ValueError('workspace_manifest_entry')
            files += 1
            total += row['bytes']
        elif row.get('kind') == 'symlink':
            if row['mode'] != 0o777 or row['bytes'] != 0 or row.get('sha256') is not None:
                raise ValueError('workspace_manifest_entry')
        elif row.get('kind') != 'directory' or row['bytes'] != 0 or row.get('sha256') is not None:
            raise ValueError('workspace_manifest_entry')
    if files > MAX_FILES or total > MAX_BYTES or total != begin['totalBytes']:
        raise ValueError('workspace_limit')
    for row in entries:
        parts = row['path'].split('/')
        for index in range(1, len(parts)):
            parent = '/'.join(parts[:index])
            ancestor = names.get(unicodedata.normalize('NFC', parent).lower())
            if not ancestor or ancestor['path'] != parent or ancestor['kind'] != 'directory':
                raise ValueError('unsafe_workspace_entry')
    validate_links(entries)
    rows = [digest_row(row) for row in entries]
    if hashlib.sha256(transfer_json(['workspace-v2', rows])).hexdigest() != begin['digest']:
        raise ValueError('workspace_manifest_digest')


def receive_workspace(stream, destination=None, operation_id=None, reuse=False, admit=None):
    """Receive one private tree. Publish WORK only after complete verification.

    One read owner, one chunk in memory, and acknowledgements after every page
    and chunk keep both the Native two-frame queue and file buffers bounded.
    EOF remains cancellation; the host owns progress and operation deadlines.
    """
    global baseline_links, baseline_entries
    destination = WORK if destination is None else destination
    frame_count = 0
    frame_limit = 1
    transfer_id = None

    def event(kind, **values):
        emit(kind, **(dict(operationId=operation_id) if operation_id else {}), **values)

    def read_frame(expected):
        nonlocal frame_count
        frame = stream.readline(MAX_TRANSFER_FRAME + 1)
        if not frame:
            raise EOFError('workspace_transfer_eof')
        if len(frame) > MAX_TRANSFER_FRAME or not frame.endswith(b'\n'):
            raise ValueError('workspace_transfer_frame')
        frame_count += 1
        if frame_count > frame_limit:
            raise ValueError('workspace_transfer_frame_count')
        value = json.loads(frame)
        if not isinstance(value, dict) or type(value.get('version')) is not int or value['version'] != 2 or any(value.get(key) != identity[key] for key in ('runId', 'generation')):
            raise ValueError('workspace_transfer_identity')
        if value.get('operationId') != operation_id:
            raise ValueError('workspace_transfer_operation')
        if value.get('kind') not in expected or (transfer_id is not None and value.get('transferId') != transfer_id):
            raise ValueError('workspace_transfer_sequence')
        return value

    if destination.exists() or destination.is_symlink():
        raise ValueError('workspace_already_exists')
    event('workspaceReady', protocol=2)
    begin = read_frame({'workspaceBegin'})
    transfer_id = begin.get('transferId')
    if not isinstance(transfer_id, str) or not 1 <= len(transfer_id) <= 128:
        raise ValueError('workspace_transfer_identity')
    for name, maximum in [('revision', 9007199254740991), ('entryCount', MAX_ENTRIES), ('totalBytes', MAX_BYTES), ('manifestBytes', MAX_MANIFEST)]:
        if type(begin.get(name)) is not int or not 0 <= begin[name] <= maximum:
            raise ValueError('workspace_transfer_limit')
    if begin['manifestBytes'] < 2 or not isinstance(begin.get('digest'), str) or not re.fullmatch('[0-9a-f]{64}', begin['digest']):
        raise ValueError('workspace_manifest_digest')
    # Allows small pages and chunks, while preventing an unbounded control flood.
    frame_limit = 4 * begin['entryCount'] + (begin['totalBytes'] + 65535) // 65536 + 32
    event('workspaceAck', transferId=transfer_id, step='begin', offset=0)
    entries = []
    manifest_bytes = 2
    while True:
        value = read_frame({'workspaceManifest', 'workspaceManifestEnd'})
        if value['kind'] == 'workspaceManifestEnd':
            break
        page = value.get('entries')
        if type(value.get('offset')) is not int or value['offset'] != len(entries) or not isinstance(page, list) or not 1 <= len(page) <= 256:
            raise ValueError('workspace_manifest_offset')
        page_bytes = len(transfer_json(page))
        if page_bytes > MAX_MANIFEST_PAGE or len(entries) + len(page) > begin['entryCount']:
            raise ValueError('workspace_manifest_limit')
        manifest_bytes += page_bytes - 2 + (1 if entries else 0)
        if manifest_bytes > begin['manifestBytes']:
            raise ValueError('workspace_manifest_length')
        entries.extend(page)
        event('workspaceAck', transferId=transfer_id, step='manifest', offset=len(entries))
    transfer_manifest(entries, begin)
    if admit:
        admit(entries)
    private = Path(tempfile.mkdtemp(prefix='.workspace-transfer-', dir=destination.parent))
    tree = private / 'tree'
    published = False
    try:
        tree.mkdir(mode=0o700)
        directories = sorted((row for row in entries if row['kind'] == 'directory'), key=lambda row: row['path'].count('/'))
        for row in directories:
            (tree / row['path']).mkdir(mode=0o700)
        for index, row in enumerate(entries):
            if row['kind'] != 'file':
                continue
            if reuse and cached_object(row):
                with verified_object(row).open('rb') as source, (tree / row['path']).open('xb') as target:
                    shutil.copyfileobj(source, target, 65536)
                    if os.getuid() == 0:
                        os.fchown(target.fileno(), 1000, 1000)
                    os.fchmod(target.fileno(), row['mode'])
                    target.flush()
                    os.fsync(target.fileno())
                continue
            event('workspaceNeed', transferId=transfer_id, index=index)
            digest = hashlib.sha256()
            offset = 0
            with (tree / row['path']).open('xb') as output:
                while True:
                    value = read_frame({'workspaceChunk', 'workspaceFileEnd'})
                    if type(value.get('index')) is not int or value['index'] != index:
                        raise ValueError('workspace_file_index')
                    if value['kind'] == 'workspaceFileEnd':
                        if offset != row['bytes'] or digest.hexdigest() != row['sha256']:
                            raise ValueError('workspace_file_digest')
                        break
                    data = value.get('data')
                    if type(value.get('offset')) is not int or value['offset'] != offset or not isinstance(data, str) or not 1 <= len(data) <= ((MAX_CHUNK + 2) // 3) * 4:
                        raise ValueError('workspace_chunk_offset')
                    chunk = base64.b64decode(data, validate=True)
                    if not chunk or len(chunk) > MAX_CHUNK or offset + len(chunk) > row['bytes']:
                        raise ValueError('workspace_chunk_limit')
                    output.write(chunk)
                    digest.update(chunk)
                    offset += len(chunk)
                    event('workspaceAck', transferId=transfer_id, step='chunk', index=index, offset=offset)
                output.flush()
                if os.getuid() == 0:
                    os.fchown(output.fileno(), 1000, 1000)
                os.fchmod(output.fileno(), row['mode'])
                os.fsync(output.fileno())
            if operation_id or destination == Path('/workspace'):
                cache_verified_file(tree / row['path'], row)
            event('workspaceAck', transferId=transfer_id, step='file', index=index, offset=offset)
        event('workspaceNeed', transferId=transfer_id, done=True)
        read_frame({'workspaceEnd'})
        install_links(entries, tree)
        for row in reversed(directories):
            directory = tree / row['path']
            descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                if os.getuid() == 0:
                    os.fchown(descriptor, 1000, 1000)
                os.fchmod(descriptor, row['mode'])
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
        if os.getuid() == 0:
            os.chown(tree, 1000, 1000)
        os.chmod(tree, 0o755)
        descriptor = os.open(tree, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        os.replace(tree, destination)
        published = True
        descriptor = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        if destination == WORK and operation_id is None:
            baseline_links = link_inventory(entries)
            baseline_entries = [dict(row) for row in entries]
        event('workspaceAccepted', transferId=transfer_id, digest=begin['digest'])
        return dict(entries=entries, digest=begin['digest'], revision=begin['revision'])
    except BaseException:
        if published:
            shutil.rmtree(destination)
        raise
    finally:
        shutil.rmtree(private)


OBJECTS = Path('/var/lib/deepfield-content')


def object_storage():
    OBJECTS.mkdir(parents=True, mode=0o700, exist_ok=True)
    info = OBJECTS.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError('workspace_object_storage')


def ensure_guest_space(entries, before=()):
    info = os.statvfs(WORK.parent)
    # Cache + complete next/undo staging + installation peak, with a fixed
    # metadata reserve. The check is independent of host reservations.
    needed = 4 * sum(row['bytes'] for row in entries) + sum(row['bytes'] for row in before) + 16 * 1024 * 1024
    if info.f_bavail * info.f_frsize < needed or (info.f_favail >= 0 and info.f_favail < 3 * len(entries) + len(before) + 64):
        raise ValueError('workspace_guest_space')


def verified_object(row):
    object_storage()
    path = OBJECTS / row['sha256']
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or info.st_mode & 0o777 != 0o400 or info.st_size != row['bytes']:
            raise ValueError('workspace_object_changed')
        digest = hashlib.sha256()
        while chunk := os.read(descriptor, 65536):
            digest.update(chunk)
        if digest.hexdigest() != row['sha256']:
            raise ValueError('workspace_object_changed')
    finally:
        os.close(descriptor)
    return path


def cached_object(row):
    try:
        verified_object(row)
        return True
    except FileNotFoundError:
        return False


def cache_verified_file(path, row):
    if cached_object(row):
        return
    object_storage()
    ensure_guest_space([row])
    temporary = OBJECTS / ('.receiving-' + uuid.uuid4().hex)
    try:
        digest = hashlib.sha256()
        size = 0
        with path.open('rb') as source, temporary.open('xb') as target:
            while chunk := source.read(65536):
                size += len(chunk)
                if size > row['bytes']:
                    raise ValueError('workspace_object_changed')
                target.write(chunk)
                digest.update(chunk)
            if size != row['bytes'] or digest.hexdigest() != row['sha256']:
                raise ValueError('workspace_object_changed')
            target.flush()
            os.fchmod(target.fileno(), 0o400)
            os.fsync(target.fileno())
        os.replace(temporary, OBJECTS / row['sha256'])
    finally:
        temporary.unlink(missing_ok=True)


def prune_guest_objects(entries):
    # Completed host references own prior checkpoints. The VM cache only needs
    # its current tree; evicted content can be requested again when integrating.
    object_storage()
    live = {row['sha256'] for row in entries if row['kind'] == 'file'}
    for path in OBJECTS.iterdir():
        if not re.fullmatch('[0-9a-f]{64}', path.name):
            continue
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('workspace_object_changed')
        if path.name not in live:
            path.unlink()


def cache_workspace_file(relative):
    # The workload is stopped. Still open without following links and validate
    # the descriptor; neither filenames nor mtime are proof of unchanged bytes.
    parent, name = parent_descriptor(relative)
    try:
        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    finally:
        os.close(parent)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_FILE:
            raise ValueError('unsafe_workspace_entry')
        digest = hashlib.sha256()
        while chunk := os.read(descriptor, 65536):
            digest.update(chunk)
        row = dict(bytes=info.st_size, sha256=digest.hexdigest())
        # A private copy is streamed after the independent complete hash pass.
        cache_verified_file(checked_path(relative), row)
        return row['sha256']
    finally:
        os.close(descriptor)


def send_workspace(stream, snapshot, operation_id):
    transfer_id = uuid.uuid4().hex
    entries = sorted(snapshot['entries'], key=lambda row: row['path'].encode('utf-8'))
    digest = hashlib.sha256(transfer_json(['workspace-v2', [digest_row(r) for r in entries]])).hexdigest()
    def event(kind, **values):
        emit(kind, operationId=operation_id, transferId=transfer_id, **values)
    frames = 0
    maximum = 4 * len(entries) + (sum(row['bytes'] for row in entries) + 65535) // 65536 + 32
    def read(expected):
        nonlocal frames
        raw = stream.readline(MAX_TRANSFER_FRAME + 1)
        if not raw:
            raise EOFError('workspace_transfer_eof')
        frames += 1
        if frames > maximum or len(raw) > MAX_TRANSFER_FRAME or not raw.endswith(b'\n'):
            raise ValueError('workspace_transfer_frame')
        value = json.loads(raw)
        if not isinstance(value, dict) or value.get('version') != 2 or any(value.get(key) != identity[key] for key in ('runId', 'generation')) or value.get('operationId') != operation_id or value.get('transferId') != transfer_id or value.get('kind') not in expected:
            raise ValueError('workspace_transfer_identity')
        return value
    def ack(step, offset, index=None):
        value = read({'workspaceAck'})
        if value.get('step') != step or value.get('offset') != offset or (index is not None and value.get('index') != index):
            raise ValueError('workspace_transfer_sequence')
    event('workspaceBegin', revision=snapshot['revision'], digest=digest, entryCount=len(entries), totalBytes=sum(r['bytes'] for r in entries), manifestBytes=len(transfer_json(entries)))
    ack('begin', 0)
    offset = 0
    while offset < len(entries):
        page = []
        size = 2
        for row in entries[offset:offset + 256]:
            extra = len(json.dumps(row, separators=(',', ':')).encode()) + (1 if page else 0)
            if size + extra > MAX_MANIFEST_PAGE:
                break
            page.append(row)
            size += extra
        if not page:
            raise ValueError('workspace_manifest_limit')
        event('workspaceManifest', offset=offset, entries=page)
        offset += len(page)
        ack('manifest', offset)
    event('workspaceManifestEnd')
    requested = set()
    while True:
        value = read({'workspaceNeed'})
        if value.get('done') is True:
            break
        index = value.get('index')
        if type(index) is not int or not 0 <= index < len(entries) or index in requested or entries[index]['kind'] != 'file':
            raise ValueError('workspace_file_index')
        requested.add(index)
        row = entries[index]
        offset = 0
        with verified_object(row).open('rb') as source:
            while chunk := source.read(MAX_CHUNK):
                event('workspaceChunk', index=index, offset=offset, data=base64.b64encode(chunk).decode('ascii'))
                offset += len(chunk)
                ack('chunk', offset, index)
        event('workspaceFileEnd', index=index)
        ack('file', offset, index)
    event('workspaceEnd', digest=digest)
    if read({'workspaceAccepted'}).get('digest') != digest:
        raise ValueError('workspace_manifest_digest')
    prune_guest_objects(entries)


def integrate_streamed_workspace(stream, request, revision):
    before = workspace_checkpoint(revision, contents=False)
    if request.get('expectedRevision') != revision or request.get('expectedDigest') != before['digest']:
        raise ValueError('version_conflict')
    current = {row['path']: row for row in before['entries']}
    def admit(entries):
        validate_links(entries, baseline_links)
        desired = {row['path']: row for row in entries}
        for name in ('requirements.txt', 'package.json', 'package-lock.json'):
            if current.get(name) != desired.get(name):
                raise ValueError('dependency_manifest_changed')
        for row in entries:
            previous = current.get(row['path'])
            if previous and (row['kind'] != previous['kind'] or row['mode'] != previous['mode']):
                raise ValueError('unsafe_workspace_entry')
            if not previous and row['kind'] == 'file' and row['mode'] & 0o111:
                raise ValueError('unsafe_workspace_entry')
        ensure_guest_space(entries, before['entries'])
    TRANSACTIONS.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = TRANSACTIONS.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError('transaction_storage_unsafe')
    with tempfile.TemporaryDirectory(dir=TRANSACTIONS) as temporary:
        root = Path(temporary)
        received = receive_workspace(stream, root / 'received', request['operationId'], reuse=True, admit=admit)
        entries = received['entries']
        # Both copies are fully written and synchronized before WORK changes.
        _stage_tree(before['entries'], root / 'undo')
        _stage_tree(entries, root / 'next')
        try:
            _install_tree(entries, root / 'next')
            after = workspace_checkpoint(revision + 1, contents=False)
            if after['digest'] != tree_digest(entries):
                raise RuntimeError('integration_verification_failed')
        except Exception:
            try:
                _install_tree(before['entries'], root / 'undo')
                if workspace_checkpoint(revision, contents=False)['digest'] != before['digest']:
                    raise RuntimeError('rollback_verification_failed')
            except Exception as error:
                raise RuntimeError('integration_unconfirmed') from error
            return dict(outcome='rolled_back', revision=revision, digest=before['digest'], error='integration_failed')
    prune_guest_objects(after['entries'])
    return dict(outcome='committed', revision=revision + 1, digest=after['digest'])


def emit_export_manifest(entries, paged=False):
    if not paged:
        emit('manifest', files=entries)
        return
    manifest_bytes = 2 + sum(len(transfer_json(row)) for row in entries) + max(0, len(entries) - 1)
    # emit() escapes Unicode. Bound its actual JSON representation as well as
    # the canonical UTF-8 metadata length, so every wire frame stays small.
    sizes = [len(json.dumps(row, separators=(',', ':')).encode('utf-8')) for row in entries]
    if manifest_bytes > MAX_MANIFEST or any(size + 2 > MAX_MANIFEST_PAGE for size in sizes):
        raise ValueError('export_manifest_limit')
    emit('manifestBegin', protocol=2, count=len(entries), totalBytes=sum(row['bytes'] for row in entries), manifestBytes=manifest_bytes)
    page = []
    page_bytes = 2
    offset = 0
    for row, size in zip(entries, sizes):
        if page and (len(page) >= 256 or page_bytes + size + 1 > MAX_MANIFEST_PAGE):
            emit('manifestPage', offset=offset, files=page)
            offset += len(page)
            page = []
            page_bytes = 2
        page_bytes += size + (1 if page else 0)
        page.append(row)
    if page:
        emit('manifestPage', offset=offset, files=page)
    emit('manifestEnd')


def export_workspace(paged=False):
    """Called only after workload stop and read-only remount; bodies stay streamed."""
    entries = []
    for row in scan_workspace():
        if row['kind'] != 'file':
            continue
        digest = hashlib.sha256()
        with (WORK / row['path']).open('rb') as stream:
            while chunk := stream.read(65536):
                digest.update(chunk)
        entries.append(dict(path=row['path'], type='file', bytes=row['bytes'], sha256=digest.hexdigest()))
    emit_export_manifest(entries, paged=paged)
    for index, entry in enumerate(entries):
        with (WORK / entry['path']).open('rb') as stream:
            while chunk := stream.read(65536):
                emit('data', index=index, data=base64.b64encode(chunk).decode('ascii'))
        emit('fileEnd', index=index)
    emit('exportEnd')



def main():
    global prepared_requirements_hash, prepared_node_manifests
    if platform.machine() != 'aarch64' or os.getuid() != 0:
        raise RuntimeError('unsupported_guest')
    request_bytes = sys.stdin.buffer.readline(MAX_REQUEST + 1)
    if len(request_bytes) > MAX_REQUEST or not request_bytes.endswith(b'\n'):
        raise ValueError('request_frame_limit')
    request = json.loads(request_bytes)
    if not isinstance(request, dict) or type(request.get('version')) is not int or request['version'] not in (1, 2):
        raise ValueError('protocol_version')
    streamed = request['version'] == 2
    if streamed and request.get('workspacePolicy') != WORKSPACE_POLICY_VERSION:
        raise ValueError('workspace_policy_version')
    if streamed and (request.get('workspaceTransfer') is not True or request.get('mode') != 'interactive' or 'files' in request or 'workspaceTree' in request):
        raise ValueError('workspace_transfer_request')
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
    toolchain = verify_coding_toolchain()
    if streamed:
        setup_groups()
        received = receive_workspace(sys.stdin.buffer)
        manifest_hashes = {row['path']: row['sha256'] for row in received['entries'] if row['kind'] == 'file'}
    else:
        manifest_hashes = {str(path.relative_to(WORK)): hashlib.sha256(data).hexdigest() for path, data in imported}
    prepared_requirements_hash = manifest_hashes.get('requirements.txt')
    if payload and payload['requirementsSha256'] != prepared_requirements_hash:
        raise ValueError('python_dependencies_payload')
    for name, key in [('package.json', 'packageSha256'), ('package-lock.json', 'lockSha256')]:
        prepared_node_manifests[name] = manifest_hashes.get(name)
        if node_payload and node_payload[key] != prepared_node_manifests[name]:
            raise ValueError('node_dependencies_payload')
    if not streamed:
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
    if 'workspaceTree' in request:
        import_workspace_tree(request['workspaceTree'])
    if payload:
        emit('dependencyPreparing', language='python', preparationId=payload['preparationId'])
        prepare_python_dependencies(payload, dependencies)
    if node_payload:
        emit('dependencyPreparing', language='node', preparationId=node_payload['preparationId'])
        prepare_node_dependencies(node_payload, node_dependencies)
    emit('ready', python=platform.python_version(), codingToolchain=toolchain, pythonPreparationId=payload['preparationId'] if payload else None, nodePreparationId=node_payload['preparationId'] if node_payload else None)
    if mode == 'interactive':
        scan_workspace()
        closed_operation = interactive(sys.stdin.buffer, streamed=streamed)
        if not streamed:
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
    if streamed:
        snapshot, receipt = final_delivery_checkpoint(closed_operation[1], closed_operation[0])
        send_delivery_receipt(receipt)
        send_workspace(sys.stdin.buffer, snapshot, closed_operation[0])
        emit('exportEnd')
    else:
        export_workspace()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Fatal errors never emit exportEnd. Host stops the VM; receipt stays failed.
        emit('error', error=type(error).__name__, message=str(error)[:500], diagnostic=getattr(error, 'diagnostic', '')[:4096])
        raise SystemExit(1)
