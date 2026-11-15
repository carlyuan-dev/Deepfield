import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { receiveGuestExport, freezeGuestExport } from './guest-export.js';
import { EXECUTION_MAX_INITIAL_FRAME } from './limits.js';

interface ProbeOptions {
  /** All paths are trusted host configuration, not model-supplied arguments. */
  executable: string; runtimeRoot: string; kernel: string; supervisor: string; storage: string;
  request: { files: { path: string; contentBase64: string }[]; commands: { command: string; timeoutSeconds?: number }[] };
  signal?: AbortSignal;
  onReady?: () => void;
}

/** Stage-0 host owner. Not registered as a Chat tool; does not apply files. */
export async function runExecutionPrototype(options: ProbeOptions) {
  options.signal?.throwIfAborted();
  const runId = randomUUID();
  const generation = randomUUID();
  const request = JSON.stringify({ ...options.request, version: 1, runId, generation }) + '\n';
  if (Buffer.byteLength(request) > EXECUTION_MAX_INITIAL_FRAME) throw new Error('execution_request_limit');
  const root = await mkdtemp(join(options.storage, 'execution-'));
  const requestPath = join(root, 'request.json');
  await writeFile(requestPath, request, { flag: 'wx', mode: 0o600 });
  async function persist(value: Record<string, unknown>) {
    const temporary = join(root, `receipt-${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify({ version: 1, runId, generation, ...value }), { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(root, 'receipt.json'));
  }
  // Persist intent before crossing into the side-effecting backend.
  await persist({ status: 'starting', stop: 'unknown' });
  options.signal?.throwIfAborted();
  const child = spawn(options.executable, ['--runtime-root', options.runtimeRoot, '--kernel', options.kernel,
    '--supervisor', options.supervisor, '--request', requestPath], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  });
  let stderr = Buffer.alloc(0);
  let terminalError: Error | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const transfer = new AbortController();
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', error => { terminalError = error; });
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  function stop(error: Error) {
    terminalError ??= error;
    if (!transfer.signal.aborted) transfer.abort(error);
    // Destroying the stream releases a blocked parser; SIGTERM asks the helper
    // to stop its entire VM. A forced exit never substitutes for stop evidence.
    child.stdout.destroy(error);
    child.stdin.end();
    child.kill('SIGTERM');
    killTimer ??= setTimeout(() => child.kill('SIGKILL'), 10_000);
  }
  child.stdout.on('error', () => { /* Async iteration observes the same error. */ });
  child.stdin.on('error', error => { if (!terminalError) stop(error); });
  child.stderr.on('data', (chunk: Buffer) => {
    if (chunk.length > 1024 * 1024 - stderr.length) { stop(new Error('helper_diagnostic_limit')); return; }
    stderr = Buffer.concat([stderr, chunk]);
  });
  const onAbort = () => stop(new Error('execution_cancelled'));
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  const deadline = setTimeout(() => stop(new Error('execution_deadline')), 360_000);
  let status: 'completed' | 'cancelled' | 'failed' = 'failed';
  let stopState: 'stopped' | 'unknown' = 'unknown';
  let artifact: Awaited<ReturnType<typeof freezeGuestExport>> | undefined;
  let errorMessage: string | undefined;
  function evidence() {
    let state: 'stopped' | 'unknown' = 'unknown';
    for (const line of stderr.toString('utf8').split('\n')) {
      try {
        const value = JSON.parse(line);
        if (value.kind === 'hostStop' && value.runId === runId && value.generation === generation &&
          (value.state === 'stopped' || value.state === 'unknown')) state = value.state;
      } catch { /* ArgumentParser diagnostics are not receipt frames. */ }
    }
    return state;
  }
  try {
    const received = await receiveGuestExport({ runId, generation, storage: root,
      stream: child.stdout, signal: transfer.signal,
      ...(options.onReady ? { onReady: options.onReady } : {}),
    });
    const exit = await closed;
    stopState = evidence();
    if (terminalError) throw terminalError;
    if (options.signal?.aborted) throw new Error('execution_cancelled');
    if (exit.code !== 0) throw new Error(`helper_failed:${exit.code ?? exit.signal}`);
    artifact = await freezeGuestExport(received, async () => ({ runId, generation, state: stopState }));
    status = 'completed';
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) stop(error instanceof Error ? error : new Error('execution_failed'));
    await closed;
    stopState = evidence();
    status = options.signal?.aborted ? 'cancelled' : 'failed';
    errorMessage = (error instanceof Error ? error.message : 'execution_failed').slice(0, 500);
  } finally {
    clearTimeout(deadline);
    if (killTimer) clearTimeout(killTimer);
    options.signal?.removeEventListener('abort', onAbort);
  }
  await persist({ status, stop: stopState, ...(artifact ? { candidate: artifact.storagePath } : {}), ...(errorMessage ? { error: errorMessage } : {}) });
  return { runId, generation, storagePath: root, status, stop: stopState, artifact, error: errorMessage };
}
