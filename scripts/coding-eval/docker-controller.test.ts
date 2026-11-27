import { expect, it } from 'vitest';
import { dockerController } from './docker-controller-source.js';
import { boundedCommand } from './bounded-command.js';
import { openDockerChannel } from './docker-channel.js';

// Execute the generated production function with real OS pipes/selectors. The
// process/stop fixture controls exactly when bytes and EOF become observable;
// os.read itself is never mocked, so temporary empty reads really raise EAGAIN.
const probe = `import ast, json, os, re, resource, selectors, signal, subprocess, sys, threading, time, types
source = ast.parse(sys.stdin.read())
function = next(node for node in source.body if isinstance(node, ast.FunctionDef) and node.name == 'run_command')
configuration = [node for node in source.body if isinstance(node, ast.Assign) and any(isinstance(name, ast.Name) and name.id == 'DOCKER_COMMAND_PATH' for name in node.targets)]
mode = sys.argv[1]
real_selector = selectors.DefaultSelector
class Process:
    def __init__(self, mode):
        self.mode = mode
        self.done = threading.Event()
        self.stop = threading.Event()
        self.read_fd, self.write_fd = os.pipe()
        self.stdout = os.fdopen(self.read_fd, 'rb', buffering=0)
        self.returncode = 0
        if mode == 'drain': os.write(self.write_fd, b'prefix\\n')
        def writer():
            try:
                time.sleep(.05)
                os.write(self.write_fd, b'tail-after-empty\\n')
                if mode == 'timeout': self.stop.wait(2)
            except BrokenPipeError:
                pass
            finally:
                os.close(self.write_fd)
                self.done.set()
        self.writer = threading.Thread(target=writer)
        self.writer.start()
    def poll(self):
        if self.mode == 'drain': return 0
        return self.returncode if self.done.is_set() else None
    def wait(self, timeout):
        return self.returncode
class StaleReadiness:
    def __init__(self): self.inner = real_selector(); self.first = True
    def register(self, file, events): self.key = self.inner.register(file, events); return self.key
    def unregister(self, file): return self.inner.unregister(file)
    def select(self, timeout):
        if self.first:
            self.first = False
            return [(self.key, selectors.EVENT_READ)]
        return self.inner.select(timeout)
    def close(self): self.inner.close()
current = None
def popen(*args, **kwargs):
    global current
    current = Process(mode)
    return current
def quiesce():
    if current.mode == 'timeout':
        current.returncode = -9
        current.stop.set()
        current.writer.join(1)
namespace = dict(os=os, re=re, resource=resource, signal=signal, time=time, MAX_BYTES=1024*1024,
    subprocess=types.SimpleNamespace(Popen=popen, PIPE=subprocess.PIPE, STDOUT=subprocess.STDOUT, DEVNULL=subprocess.DEVNULL),
    selectors=types.SimpleNamespace(DefaultSelector=StaleReadiness if mode in ('readiness', 'timeout') else real_selector, EVENT_READ=selectors.EVENT_READ),
    quiesce=quiesce)
exec(compile(ast.Module(body=configuration + [function], type_ignores=[]), '<generated-controller>', 'exec'), namespace)
try:
    result = namespace['run_command']('fixture', .12 if mode == 'timeout' else 1, {})
    current.writer.join(1)
    print(json.dumps(result))
finally:
    current.stop.set()
    current.writer.join(2)
`;

it.each(['drain', 'readiness', 'timeout'] as const)('keeps command output and termination honest after a temporary empty %s pipe read', async mode => {
  const output = await boundedCommand('python3', ['-I', '-c', probe, mode], { input: Buffer.from(await dockerController()), timeoutMs: 5000 });
  const result = JSON.parse(output.toString());
  const expected = `${mode === 'drain' ? 'prefix\n' : ''}tail-after-empty\n`;
  expect(result).toEqual({ version: 1, exitCode: mode === 'timeout' ? 124 : 0, timedOut: mode === 'timeout',
    output: expected, truncated: false, outputBytes: Buffer.byteLength(expected), retainedBytes: Buffer.byteLength(expected) });
});

it('bounds a controller that never closes stdout through the existing outer channel deadline', async () => {
  const connection = openDockerChannel(process.execPath, ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000);'], 'unused', new AbortController().signal, 100);
  try { await expect(connection.channel.next()).rejects.toThrow('docker_control_timeout'); }
  finally { connection.destroy(); }
});
