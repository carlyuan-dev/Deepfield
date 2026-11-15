# Trusted control code, supplied with python -I -S -c; never stored in source.
# File operations below are assembled from the production guest supervisor.
import shutil
import selectors
import resource
import signal
import subprocess
import time

def users():
    found = []
    for item in Path('/proc').iterdir():
        if not item.name.isdigit():
            continue
        try:
            # comm is attacker-controlled and may itself contain ') ' or a
            # fake state. The kernel's state field follows the final ') '.
            if item.stat().st_uid == 1000 and (item / 'stat').read_text().rsplit(') ', 1)[1].split()[0] != 'Z':
                found.append(int(item.name))
        except (FileNotFoundError, ProcessLookupError):
            pass
    return found

def quiesce():
    for _ in range(100):
        current = users()
        if not current:
            return
        for pid in current:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        time.sleep(.01)
    raise RuntimeError('execution_descendants_unconfirmed')

def run_command(command, timeout):
    def child():
        os.setgroups([])
        os.setgid(1000)
        os.setuid(1000)
        resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_BYTES, MAX_BYTES))
        resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
        os.umask(0o077)
    environment = {'PATH': '/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:/usr/local/bin:/usr/bin:/bin', 'HOME': '/tmp', 'PYTHONDONTWRITEBYTECODE': '1', 'PYTHONPYCACHEPREFIX': '/tmp/pycache', 'TMPDIR': '/tmp', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_COUNT': '2', 'GIT_CONFIG_KEY_0': 'safe.directory', 'GIT_CONFIG_VALUE_0': '/workspace', 'GIT_CONFIG_KEY_1': 'safe.directory', 'GIT_CONFIG_VALUE_1': '/testbed'}
    process = subprocess.Popen(['/bin/bash', '-c', command], cwd='/workspace', env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True, preexec_fn=child)
    selector = selectors.DefaultSelector()
    selector.register(process.stdout, selectors.EVENT_READ)
    os.set_blocking(process.stdout.fileno(), False)
    output = bytearray(); total = 0; timed_out = False
    deadline = time.monotonic() + timeout
    try:
        while process.poll() is None:
            if time.monotonic() >= deadline:
                timed_out = True
                break
            for key, _ in selector.select(.02):
                chunk = os.read(key.fileobj.fileno(), 65536)
                total += len(chunk)
                output.extend(chunk[:max(0, 65536 - len(output))])
        quiesce()
        process.wait(timeout=2)
        while True:
            chunk = os.read(process.stdout.fileno(), 65536)
            if not chunk:
                break
            total += len(chunk); output.extend(chunk[:max(0, 65536 - len(output))])
    finally:
        quiesce(); selector.close(); process.stdout.close()
    return dict(version=1, exitCode=124 if timed_out else process.returncode, timedOut=timed_out, output=output.decode('utf-8', errors='replace'), truncated=total > len(output), outputBytes=total, retainedBytes=len(output))

def main_control():
    global WORK
    request = json.load(sys.stdin)
    action = request['action']
    if action == 'prepare':
        # Docker unmounts volumes after create; tmpfs copy-up cannot persist.
        # The keeper retains the image checkout at /testbed and seeds both
        # bounded volumes only after it is running and holding their mounts.
        WORK = Path('/testbed')
        entries = scan_workspace()
        actual = {row['path']: hashlib.sha256(read_bytes(row['path'])).hexdigest() for row in entries if row['kind'] == 'file'}
        expected = {row['path']: hashlib.sha256(base64.b64decode(row['contentBase64'], validate=True)).hexdigest() for row in request['files']}
        if actual != expected:
            raise ValueError('execution_image_baseline_mismatch:' + json.dumps({'missing': sorted(set(expected) - set(actual))[:10], 'extra': sorted(set(actual) - set(expected))[:10], 'changed': [path for path in actual.keys() & expected.keys() if actual[path] != expected[path]][:10]}))
        target = Path('/workspace')
        for row in entries:
            destination = target / row['path']
            if row['kind'] == 'directory':
                destination.mkdir(parents=True, exist_ok=True)
            else:
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_bytes(read_bytes(row['path']))
                destination.chmod((WORK / row['path']).stat().st_mode & 0o777)
            os.chown(destination, 1000, 1000)
        shutil.copytree('/testbed/.git', '/baseline-git', symlinks=True, dirs_exist_ok=True)
        # Mount points remain present in both worker aliases. Git is owned by
        # root and mounted read-only; the workload cannot replace the mount.
        (target / '.git').mkdir(exist_ok=True)
        os.chown(target, 1000, 1000)
        WORK = target
        print(json.dumps({'ok': True}))
    elif action == 'export':
        # The keeper's /testbed remains the immutable prepared image tree;
        # /workspace is the stopped workload volume. Production patches support
        # text changes, not Git executable-mode changes or new executables.
        for row in scan_workspace():
            if row['kind'] == 'file':
                path = WORK / row['path']
                baseline = Path('/testbed') / row['path']
                before = baseline.lstat().st_mode & 0o111 if baseline.is_file() else 0
                if bool(path.lstat().st_mode & 0o111) != bool(before):
                    raise ValueError('execution_mode_changed')
        identity = {'runId': request['runId'], 'generation': request['generation']}
        def emit(kind, **values):
            print(json.dumps(dict(kind=kind, **identity, **values)), flush=True)
        emit('ready'); emit('quiescent')
        rows = [dict(path=row['path'], type='file', bytes=row['bytes'], sha256=hashlib.sha256(read_bytes(row['path'])).hexdigest()) for row in scan_workspace() if row['kind'] == 'file']
        emit('manifest', files=rows)
        for index, row in enumerate(rows):
            data = read_bytes(row['path'])
            for offset in range(0, len(data), 65536):
                emit('data', index=index, data=base64.b64encode(data[offset:offset+65536]).decode('ascii'))
            emit('fileEnd', index=index)
        emit('exportEnd')
    else:
        quiesce()
        try:
            if action == 'read':
                value = read_file(request['path'])
            elif action == 'list':
                value = list_files(request['path'])
            elif action == 'search':
                value = search_files(request['path'], request['query'], request.get('offset', 0), request.get('limit', 100))
            elif action == 'write':
                value = write_file(request['path'], request['contentBase64'], request['expectedVersion'])
            elif action == 'exec':
                value = run_command(request['command'], request['timeoutSeconds'])
            else:
                raise ValueError('invalid_command')
            print(json.dumps({'ok': True, 'value': value}))
        except ValueError as error:
            print(json.dumps({'ok': False, 'error': str(error)}))

main_control()
