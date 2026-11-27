import re
# Trusted control code, supplied with python -I -S -c; never stored in source.
# File operations below are assembled from the production guest supervisor.
import shutil
import selectors
import resource
import signal
import subprocess
import time

DOCKER_COMMAND_PATH = '/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:/usr/local/bin:/usr/bin:/bin'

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

def run_command(command, timeout, runtime_environment):
    def child():
        os.setgroups([])
        os.setgid(1000)
        os.setuid(1000)
        resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_BYTES, MAX_BYTES))
        resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
        os.umask(0o077)
    environment = {'PATH': DOCKER_COMMAND_PATH, 'HOME': '/tmp', 'PYTHONDONTWRITEBYTECODE': '1', 'PYTHONPYCACHEPREFIX': '/tmp/pycache', 'TMPDIR': '/tmp', 'LANG': 'C.UTF-8', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_COUNT': '2', 'GIT_CONFIG_KEY_0': 'safe.directory', 'GIT_CONFIG_VALUE_0': '/workspace', 'GIT_CONFIG_KEY_1': 'safe.directory', 'GIT_CONFIG_VALUE_1': '/testbed'}
    controls = r'^(?:PATH|TMPDIR|USER|LOGNAME|SHELL|BASH_ENV|ENV|SHELLOPTS|BASHOPTS|CDPATH|IFS)$|^(?:GIT_|PYTHON|LD_|DYLD_)'
    if not isinstance(runtime_environment, dict) or len(runtime_environment) > 32 or any(
        not isinstance(key, str) or not re.fullmatch(r'[A-Z][A-Z0-9_]{0,63}', key) or re.match(controls, key)
        or (key == 'HOME' and (not isinstance(value, str) or not re.fullmatch(r'/opt/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*/?', value)))
        or not isinstance(value, str) or len(value) > 4096 or re.search(r'[\x00-\x1f\x7f]', value)
        for key, value in runtime_environment.items()
    ):
        raise ValueError('evaluation_environment_invalid')
    environment.update(runtime_environment)
    # Keep cwd aligned with the prepared image's editable/package installation.
    process = subprocess.Popen(['/bin/bash', '-o', 'pipefail', '-c', command], cwd='/testbed', env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True, preexec_fn=child)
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
                try:
                    chunk = os.read(key.fileobj.fileno(), 65536)
                except BlockingIOError:
                    continue
                if not chunk:
                    selector.unregister(key.fileobj)
                    continue
                total += len(chunk)
                output.extend(chunk[:max(0, 65536 - len(output))])
        quiesce()
        process.wait(timeout=2)
        # The workload has stopped. Drain to actual EOF as in the production
        # guest; a temporary empty nonblocking read is not an end of output.
        # The host control channel still enforces its independent deadline.
        os.set_blocking(process.stdout.fileno(), True)
        while True:
            chunk = os.read(process.stdout.fileno(), 65536)
            if not chunk:
                break
            total += len(chunk); output.extend(chunk[:max(0, 65536 - len(output))])
    finally:
        quiesce(); selector.close(); process.stdout.close()
    return dict(version=1, exitCode=124 if timed_out else process.returncode, timedOut=timed_out, output=output.decode('utf-8', errors='replace'), truncated=total > len(output), outputBytes=total, retainedBytes=len(output))

def save_state(value):
    temporary = Path('/volume/.state-' + uuid.uuid4().hex)
    with temporary.open('x') as output:
        output.write(json.dumps(value, separators=(',', ':')))
        output.flush()
        os.fsync(output.fileno())
    temporary.chmod(0o600)
    os.replace(temporary, '/volume/state.json')


def main_control():
    global WORK, baseline_links, baseline_entries
    stream = sys.stdin.buffer
    raw = stream.readline(MAX_OPERATION_FRAME + 1)
    if not raw.endswith(b'\n') or len(raw) > MAX_OPERATION_FRAME:
        raise ValueError('operation_frame_limit')
    request = json.loads(raw)
    if not isinstance(request, dict) or request.get('version') != 2:
        raise ValueError('protocol_version')
    for name in ('runId', 'generation'):
        if not isinstance(request.get(name), str) or not 1 <= len(request[name]) <= 128:
            raise ValueError('operation_identity')
        identity[name] = request[name]
    action = request.get('action')
    if action == 'prepare':
        if request.get('workspacePolicy') != WORKSPACE_POLICY_VERSION:
            raise ValueError('workspace_policy_version')
        if request.get('mode') != 'interactive' or request.get('workspaceTransfer') is not True or 'files' in request or 'workspaceTree' in request:
            raise ValueError('workspace_transfer_request')
        toolchain = verify_coding_toolchain(path=DOCKER_COMMAND_PATH, shell='/bin/bash')
        Path('/volume').chmod(0o700)
        # The keeper retains the complete immutable image checkout. Compare all
        # metadata and streamed hashes before publishing the initial WORK.
        WORK = Path('/testbed')
        baseline_links = None  # Trusted, immutable prepared image; validate its graph before binding.
        baseline = workspace_checkpoint(0, contents=False) if request.get('verifyImageBaseline') else None
        WORK = Path('/volume/work')
        def admit(entries):
            ensure_guest_space(entries)
            if baseline is not None and tree_digest(entries) != baseline['digest']:
                raise ValueError('execution_image_baseline_mismatch')
        receive_workspace(stream, admit=admit)
        shutil.copytree('/testbed/.git', '/baseline-git', symlinks=True, dirs_exist_ok=True)
        # Git versions with the early ownership protection ignore safe.directory
        # from command-line/environment config. Match the workspace owner instead;
        # the worker still receives this baseline through a read-only mount.
        os.chown('/baseline-git', 1000, 1000)
        (WORK / '.git').mkdir(exist_ok=True)
        save_state(dict(identity, revision=0, sequence=0, operations=[], baselineLinks=baseline_links, baselineEntries=baseline_entries))
        emit('prepared', protocol=2, codingToolchain=toolchain)
        return
    state = json.loads(Path('/volume/state.json').read_text())
    if any(state.get(name) != identity[name] for name in ('runId', 'generation')):
        raise ValueError('operation_identity')
    baseline_links = state.get('baselineLinks', {})
    baseline_entries = state.get('baselineEntries')
    operation_id = request.get('operationId')
    sequence = request.get('sequence')
    if not isinstance(operation_id, str) or not 1 <= len(operation_id) <= 128 or operation_id in state['operations'] or type(sequence) is not int or sequence != state['sequence'] + 1 or sequence > 120:
        raise ValueError('operation_sequence')
    state['sequence'] = sequence
    state['operations'].append(operation_id)
    save_state(state)
    if action == 'export':
        # Only the keeper can export, after the trusted host has independently
        # confirmed that the worker has stopped. There is no inline body list.
        emit('quiescent')
        snapshot, receipt = final_delivery_checkpoint(state['revision'], operation_id)
        send_delivery_receipt(receipt)
        send_workspace(stream, snapshot, operation_id)
        emit('exportEnd')
        return
    quiesce()
    try:
        if action == 'read':
            value = read_file(request['path'])
        elif action == 'read_page':
            value = read_page(request['path'], request)
        elif action == 'list_page':
            value = list_page(request['path'], request)
        elif action == 'search_page':
            value = search_page(request['path'], request['query'], request)
        elif action == 'list':
            value = list_files(request['path'])
        elif action == 'search':
            value = search_files(request['path'], request['query'], request.get('offset', 0), request.get('limit', 100))
        elif action == 'write':
            value = write_file(request['path'], request['contentBase64'], request['expectedVersion'])
        elif action == 'exec':
            value = run_command(request['command'], request['timeoutSeconds'], request.get('runtimeEnvironment', {}))
        elif action == 'checkpoint':
            value = workspace_checkpoint(state['revision'], contents=False)
            send_workspace(stream, value, operation_id)
            value = dict(revision=value['revision'], digest=value['digest'])
        elif action == 'integrate':
            value = integrate_streamed_workspace(stream, request, state['revision'])
            state['revision'] = value['revision']
        else:
            raise ValueError('invalid_command')
        if action in ('write', 'exec'):
            state['revision'] += 1
        save_state(state)
        emit('operation', version=1, sequence=sequence, operationId=operation_id, ok=True, result=value)
    except (ValueError, FileNotFoundError, FileExistsError, NotADirectoryError, IsADirectoryError, PermissionError) as error:
        # Match the production supervisor: failed read-only access is a tool
        # rejection, while an unexpected mutation failure may be partial.
        if action in ('write', 'integrate') and not isinstance(error, ValueError):
            raise
        code = str(error) if str(error) in SAFE_OPERATION_ERRORS else 'file_operation_failed'
        emit('operation', version=1, sequence=sequence, operationId=operation_id, ok=False, error=code)

main_control()
