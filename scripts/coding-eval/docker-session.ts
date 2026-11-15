/** Benchmark-only transport. No import from product code into this directory. */
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { readFile, mkdir, mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExecutionRejectedError } from '@deepfield/base/execution';
import type { CodingExecutionFactory } from '../../apps/desktop/src/main/coding/execution-task.js';
import { executionNotStartedError, validateExecutionSearch, validateExecutionSearchResult, type InteractiveSession, type InteractiveSessionOptions, type InteractiveTerminal } from '../../apps/desktop/src/main/execution/interactive-session.js';
import { freezeGuestExport, receiveGuestExport, type CommandResult } from '../../apps/desktop/src/main/execution/guest-export.js';
import { receiveArtifact } from '../../apps/desktop/src/main/execution/receive-artifact.js';
import { EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../../apps/desktop/src/main/execution/limits.js';

const limits = { files: EXECUTION_MAX_FILES, bytes: EXECUTION_MAX_BYTES, entries: EXECUTION_MAX_ENTRIES, fileBytes: EXECUTION_MAX_FILE };
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export interface DockerCodingOptions {
  /** Trusted prepared image, with a complete base checkout and sanitized .git. */
  image: string;
  dockerHost: string;
  docker?: string;
  python?: string;
}

async function command(executable: string, args: string[], input: string, host: string, milliseconds = 45_000, maximum = 32 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { env: { PATH: process.env.PATH, DOCKER_HOST: host }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = Buffer.alloc(0), diagnostic = Buffer.alloc(0), failure: Error | undefined;
    const timer = setTimeout(() => { failure = new Error('docker_control_timeout'); child.kill('SIGKILL'); }, milliseconds);
    child.on('error', error => { failure = error; });
    child.stdout.on('data', (chunk: Buffer) => {
      if (output.length + chunk.length > maximum) { failure = new Error('docker_control_output_limit'); child.kill('SIGKILL'); }
      else output = Buffer.concat([output, chunk]);
    });
    child.stderr.on('data', (chunk: Buffer) => { if (diagnostic.length < 4096) diagnostic = Buffer.concat([diagnostic, chunk.subarray(0, 4096 - diagnostic.length)]); });
    child.stdin.on('error', error => { failure ??= error; });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure || code !== 0) reject(failure ?? new Error(`docker_control_failed:${args[0]}:${diagnostic.toString('utf8').slice(0, 1000)}`));
      else resolve(output);
    });
    child.stdin.end(input);
  });
}

async function controller(): Promise<string> {
  // Reuse the exact production path, descriptor, atomic-write and capacity code.
  // Only the read-only benchmark Git mount is omitted from the candidate tree.
  const source = await readFile(fileURLToPath(new URL('../../apps/desktop/native/execution/guest-supervisor.py', import.meta.url)), 'utf8');
  const startMarker = 'def checked_path(', endMarker = '\nSAFE_OPERATION_ERRORS =';
  const start = source.indexOf(startMarker), end = source.indexOf(endMarker);
  if (start < 0 || end <= start || source.lastIndexOf(startMarker) !== start || source.lastIndexOf(endMarker) !== end) throw new Error('docker_production_file_operations_missing');
  function replaceOnce(value: string, needle: string, replacement: string) {
    const index = value.indexOf(needle);
    if (index < 0 || value.indexOf(needle, index + needle.length) >= 0) throw new Error('docker_production_file_operations_changed');
    return value.slice(0, index) + replacement + value.slice(index + needle.length);
  }
  const operations = replaceOnce(replaceOnce(source.slice(start, end),
    "    parts = value.split('/')\n    if len(parts) > 128",
    "    parts = value.split('/')\n    if '.git' in parts:\n        raise ValueError('invalid_path')\n    if len(parts) > 128"),
    '        for name in sorted(dirs + names):',
    "        if Path(directory) == WORK and '.git' in dirs:\n            dirs.remove('.git')\n        for name in sorted(dirs + names):");
  return `import os, sys, json, base64, hashlib, stat, unicodedata, uuid\nfrom pathlib import Path\nMAX_BYTES=${EXECUTION_MAX_BYTES}\nMAX_FILE=${EXECUTION_MAX_FILE}\nMAX_FILES=${EXECUTION_MAX_FILES}\nMAX_ENTRIES=${EXECUTION_MAX_ENTRIES}\nWORK=Path('/workspace')\n${operations}\n${await readFile(new URL('./docker-controller.py', import.meta.url), 'utf8')}`;
}

export function createDockerCodingFactory(configuration: DockerCodingOptions): CodingExecutionFactory {
  const docker = configuration.docker ?? 'docker';
  const call = (args: string[], input = '', milliseconds?: number) => command(docker, args, input, configuration.dockerHost, milliseconds);
  return {
    async prepare(request, signal) {
      signal.throwIfAborted();
      if (request.pythonDependencies || request.nodeDependencies) throw executionNotStartedError(new Error('docker_dependencies_must_be_preinstalled'));
      // Production receiver validates portable paths, full tree quotas and bytes
      // before any container/volume is created. No dependency downloads here.
      const { tmpdir } = await import('node:os');
      const storage = await mkdtemp(join(tmpdir(), 'coding-docker-preflight-'));
      try {
        const bytes = request.files.map(file => Buffer.from(file.contentBase64, 'base64'));
        if (request.files.some((file, index) => bytes[index]!.toString('base64') !== file.contentBase64 || file.path.split('/').includes('.git'))) throw new Error('execution_import_invalid');
        await receiveArtifact({ storage, signal, limits,
          manifest: request.files.map((file, index) => ({ path: file.path, type: 'file', bytes: bytes[index]!.length, sha256: digest(bytes[index]!) })),
          read: async function* (index) { yield bytes[index]!; },
        });
        return request;
      } catch (error) { throw executionNotStartedError(error); }
      finally { await rm(storage, { recursive: true, force: true }); }
    },
    async start(options: InteractiveSessionOptions): Promise<InteractiveSession> {
      options.signal?.throwIfAborted();
      const deadline = options.deadlineMs ?? 20 * 60_000;
      if (!Number.isInteger(deadline) || deadline < 1 || deadline > 20 * 60_000) throw executionNotStartedError(new Error('execution_invalid_deadline'));
      const runId = randomUUID(), generation = randomUUID();
      const workspace = `deepfield-eval-${runId}`, git = `${workspace}-git`;
      const keeper = `${workspace}-keeper`, worker = `${workspace}-worker`;
      await mkdir(options.storage, { recursive: true, mode: 0o700 });
      const storagePath = await mkdtemp(join(options.storage, 'execution-'));
      const code = await controller().catch(error => { throw executionNotStartedError(error); });
      const image = JSON.parse((await call(['image', 'inspect', configuration.image]).catch(error => { throw executionNotStartedError(error); })).toString('utf8')) as { Id: string; Config: { Volumes?: Record<string, unknown> } }[];
      if (image.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(image[0]!.Id) || Object.keys(image[0]!.Config.Volumes ?? {}).length) throw executionNotStartedError(new Error('docker_image_configuration_invalid'));
      const imageId = image[0]!.Id;
      const python = configuration.python ?? '/usr/bin/python3';
      let accepting = true, cancelled = false, failed = false, terminal: Promise<InteractiveTerminal> | undefined;
      let queue: Promise<unknown> = Promise.resolve();
      let closing: Promise<InteractiveTerminal> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let executions = 0, operations = 0, startingWorker = false;
      let workerId = '', keeperId = '';
      let stopEvidence: unknown;
      const observed = new Map<string, string>(), commands: CommandResult[] = [];
      const control = async (container: string, request: object, milliseconds?: number) => call(['exec', '-i', '--user', '0:0', container === worker ? workerId : keeperId, python, '-I', '-S', '-c', code], JSON.stringify(request), milliseconds);
      const cleanup = async () => {
        await call(['rm', '-f', workerId || worker, keeperId || keeper]);
        await call(['volume', 'rm', workspace, git]);
      };
      async function stopped(): Promise<'stopped' | 'unknown'> {
        // Kill is intentionally independent of pending docker exec/client exit.
        try {
          try { await call(['kill', workerId || worker], '', 15_000); } catch { /* Inspect decides, never the CLI exit alone. */ }
          const state = JSON.parse((await call(['inspect', '--format', '{{json .State}}', workerId || worker], '', 15_000)).toString()) as { Running: boolean; Status: string; Pid: number };
          stopEvidence = { containerId: workerId, checkedAt: new Date().toISOString(), state };
          return !state.Running && state.Pid === 0 && state.Status === 'exited' ? 'stopped' : 'unknown';
        } catch { return 'unknown'; }
      }
      async function persist(value: InteractiveTerminal) {
        await writeFile(join(storagePath, 'receipt.json'), JSON.stringify({ ...value, backend: 'docker', worker, keeper, workerId, keeperId, workspace, git, imageId, stopEvidence }), { mode: 0o600 });
        return value;
      }
      function finish(status: 'completed' | 'cancelled' | 'failed', error?: Error): Promise<InteractiveTerminal> {
        if (terminal) return terminal;
        accepting = false;
        terminal = (async () => {
          const stop = await stopped();
          let artifact: InteractiveTerminal['artifact'];
          let reason = error?.message;
          if (status === 'completed' && stop === 'stopped' && !cancelled && !failed) {
            try {
              const output = await control(keeper, { action: 'export', runId, generation }, 45_000);
              const received = await receiveGuestExport({ runId, generation, storage: storagePath, stream: (async function* () { yield output; })() });
              artifact = await freezeGuestExport({ ...received, commands }, async () => ({ runId, generation, state: stop }));
              if (cancelled || options.signal?.aborted) {
                await chmod(artifact.storagePath, 0o700); await rm(artifact.storagePath, { recursive: true, force: true }); artifact = undefined; status = 'cancelled';
              }
            } catch (cause) { status = 'failed'; reason = cause instanceof Error ? cause.message : 'execution_export_failed'; }
          } else if (status === 'completed') { status = cancelled ? 'cancelled' : 'failed'; reason = stop === 'unknown' ? 'execution_stop_unconfirmed' : 'execution_failed'; }
          // Unknown workers and their IDs remain available for reconciliation.
          if (stop === 'stopped') {
            try { await cleanup(); }
            catch (cause) { reason = `execution_cleanup_failed:${cause instanceof Error ? cause.message : 'unknown'}`; }
          }
          const discardOnInterruption = async () => {
            if (!cancelled && !options.signal?.aborted && !failed) return false;
            if (artifact) { await chmod(artifact.storagePath, 0o700); await rm(artifact.storagePath, { recursive: true, force: true }); artifact = undefined; }
            status = cancelled || options.signal?.aborted ? 'cancelled' : 'failed';
            reason ??= status === 'cancelled' ? 'execution_cancelled' : 'execution_deadline';
            return true;
          };
          await discardOnInterruption();
          const result = () => ({ runId, generation, storagePath, status, stop, ...(artifact ? { artifact } : {}), ...(reason ? { error: reason.slice(0, 1500) } : {}) });
          let value = await persist(result());
          if (await discardOnInterruption()) value = await persist(result());
          if (timer) clearTimeout(timer);
          options.signal?.removeEventListener('abort', abort);
          return value;
        })();
        return terminal;
      }
      const abort = () => { cancelled = true; void finish('cancelled', new Error('execution_cancelled')); };
      try {
        for (const volume of [workspace, git]) await call(['volume', 'create', '--driver', 'local', '--opt', 'type=tmpfs', '--opt', 'device=tmpfs', '--opt', `o=size=${volume === workspace ? '32m' : '64m'},uid=0,gid=0,mode=0755`, volume]);
        const create = (name: string, memory: string, workload: boolean) => call(['create', '--pull', 'never', '--init', '--name', name, '--network', 'none', '--read-only', '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL', ...['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'KILL', 'SETUID', 'SETGID'].flatMap(cap => ['--cap-add', cap]), '--pids-limit', '96', '--memory', memory, '--memory-swap', memory, '--cpus', '2', '--user', '0:0', '--tmpfs', '/tmp:rw,nosuid,nodev,size=16m', '--mount', `type=volume,src=${workspace},dst=/workspace,volume-nocopy`, ...(workload ? ['--mount', `type=volume,src=${workspace},dst=/testbed,volume-nocopy`, '--mount', `type=volume,src=${git},dst=/testbed/.git,readonly,volume-nocopy`, '--mount', `type=volume,src=${git},dst=/workspace/.git,readonly,volume-nocopy`] : ['--mount', `type=volume,src=${git},dst=/baseline-git,volume-nocopy`]), '--workdir', '/workspace', '--entrypoint', '/bin/sleep', imageId, 'infinity']);
        keeperId = (await create(keeper, '256m', false)).toString('utf8').trim(); await call(['start', keeperId]);
        await control(keeper, { action: 'prepare', files: options.request.files });
        options.signal?.throwIfAborted();
        workerId = (await create(worker, '1g', true)).toString('utf8').trim(); startingWorker = true; await call(['start', workerId]);
        options.signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => { failed = true; void finish('failed', new Error('execution_deadline')); }, deadline);
        if (options.signal?.aborted) { abort(); throw new Error('execution_cancelled'); }
      } catch (error) {
        if (startingWorker) {
          failed = true;
          const receipt = await finish(options.signal?.aborted ? 'cancelled' : 'failed', error instanceof Error ? error : new Error('execution_start_failed'));
          throw Object.assign(error instanceof Error ? error : new Error('execution_start_failed'), { receipt });
        }
        // No workload can launch during preparation; remove only owned resources.
        const cleanupFailures: string[] = [];
        try { await call(['rm', '-f', workerId || worker, keeperId || keeper]); } catch (failure) { cleanupFailures.push(String(failure).slice(0, 1000)); }
        try { await call(['volume', 'rm', workspace, git]); } catch (failure) { cleanupFailures.push(String(failure).slice(0, 1000)); }
        await persist({ runId, generation, storagePath, status: 'failed', stop: 'stopped', error: [String(error), ...cleanupFailures].join('; ').slice(0, 3000) });
        throw executionNotStartedError(error);
      }
      function enqueue<T>(job: () => Promise<T>): Promise<T> {
        if (!accepting) return Promise.reject(new Error('execution_session_closed'));
        const pending = queue.then(async () => {
          if (!accepting) throw new Error('execution_session_closed');
          try { return await job(); }
          catch (error) {
            if (!(error instanceof ExecutionRejectedError)) { failed = true; await finish(cancelled ? 'cancelled' : 'failed', error instanceof Error ? error : new Error('execution_operation_failed')); }
            throw error;
          }
        }); queue = pending.catch(() => {}); return pending;
      }
      async function operation<T>(request: object, milliseconds?: number): Promise<T> {
        if (operations >= 119) throw new ExecutionRejectedError('execution_operation_budget_exhausted');
        operations++;
        const reply = JSON.parse((await control(worker, request, milliseconds)).toString('utf8')) as { ok: boolean; value: T; error?: string };
        if (!reply.ok) {
          const allowed = new Set(['invalid_path', 'file_limit', 'workspace_limit', 'unsafe_workspace_entry', 'version_conflict', 'invalid_content', 'binary_file', 'directory_not_found', 'file_not_found', 'invalid_search']);
          if (!reply.error || !allowed.has(reply.error)) throw new Error('execution_invalid_reply');
          throw new ExecutionRejectedError(`execution_${reply.error}`);
        }
        return reply.value;
      }
      return {
        runId, generation,
        read(path) { return enqueue(async () => { const value = await operation<{ text: string; version: string }>({ action: 'read', path }); observed.set(path, value.version); return value; }); },
        list(path) { return enqueue(() => operation({ action: 'list', path })); },
        search(path, query, offset = 0, limit = 100) { return enqueue(async () => {
          validateExecutionSearch(path, query, offset, limit);
          return validateExecutionSearchResult(await operation({ action: 'search', path, query, offset, limit }), path, offset, limit);
        }); },
        write(path, text, expectedVersion) { return enqueue(async () => {
          if (typeof text !== 'string' || Buffer.byteLength(text) > EXECUTION_MAX_FILE) throw new ExecutionRejectedError('execution_file_limit');
          if (expectedVersion !== null && observed.get(path) !== expectedVersion) throw new ExecutionRejectedError('execution_read_required');
          const value = await operation<{ version: string }>({ action: 'write', path, contentBase64: Buffer.from(text).toString('base64'), expectedVersion }); observed.set(path, value.version); return value;
        }); },
        exec(command, timeoutSeconds) { return enqueue(async () => {
          if (typeof command !== 'string' || !command || command.length > 16384 || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 30) throw new ExecutionRejectedError('execution_command_limit');
          if (executions >= 40) throw new ExecutionRejectedError('execution_command_budget_exhausted');
          observed.clear();
          const value = await operation<Awaited<ReturnType<InteractiveSession['exec']>>>({ action: 'exec', command, timeoutSeconds }, timeoutSeconds * 1000 + 10_000);
          commands.push({ index: executions++, exitCode: value.exitCode, timedOut: value.timedOut, output: value.output, truncated: value.truncated }); return value;
        }); },
        close() { if (terminal) return terminal; if (closing) return closing; closing = queue.then(() => finish('completed')); return closing; },
        cancel() { cancelled = true; return finish('cancelled', new Error('execution_cancelled')); },
      };
    },
  };
}
