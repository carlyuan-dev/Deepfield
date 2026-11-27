import { spawn } from 'node:child_process';
import { access, lstat, mkdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { arch, platform, release } from 'node:os';

export interface ExecutionRuntime {
  executable: string; runtimeRoot: string; kernel: string; supervisor: string;
  /** Host-owned bounded VM slot; never provided by a model. */
  slotId?: string;
}
export interface ExecutionRuntimeStatus {
  state: 'unprepared' | 'preparing' | 'ready' | 'repairing' | 'failed' | 'blocked';
  version: string;
  activeTasks: number;
  lastError?: { code: string; message: string };
}
export interface ExecutionRuntimeLease {
  runtime: ExecutionRuntime;
  /** Release only after trusted backend stop evidence. Unknown stop blocks this manager; native slots require trusted stop or a new system boot. */
  release(stop?: 'stopped' | 'unknown'): void;
}

const VERSION = 'python-node-typescript-v2';
const messages: Record<string, string> = {
  execution_scope_closed: '父执行任务已结束，不能再创建子环境。',
  execution_platform_unsupported: '执行环境需要 Apple Silicon 和 macOS 26 或更高版本。',
  execution_component_missing: '应用内的执行组件缺失或不可用，请重新安装应用。',
  execution_space_insufficient: '磁盘可用空间不足，请释放空间后重试。',
  execution_runtime_busy: '执行环境正在使用或准备中，请稍后重试。',
  execution_runtime_blocked: '无法确认上一任务已停止。请重新启动电脑后再使用执行环境。',
  execution_runtime_corrupt: '执行环境校验失败，请重试准备或修复环境。',
  execution_prepare_timed_out: '执行环境准备超时，请重试。',
  execution_prepare_output_limit: '执行环境准备输出异常，请重试。',
  execution_prepare_failed: '执行环境准备失败，请重试或修复环境。',
};

export class ExecutionRuntimeError extends Error {
  constructor(readonly code: string) { super(messages[code] ?? messages.execution_prepare_failed); this.name = 'ExecutionRuntimeError'; }
}

function diagnostic(value: unknown): string {
  return String(value).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/((?:authorization|token|api[_-]?key|password|secret)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s,"']+/gi, '$1[redacted]')
    .replace(/\bsk-[\w-]{12,}/g, '[redacted]').slice(-16 * 1024);
}

/** Owns one root task group with bounded, separately locked VM slots. */
export class ExecutionRuntimeManager {
  private operation: Promise<ExecutionRuntime> | undefined;
  private state: ExecutionRuntimeStatus['state'] = 'unprepared';
  private lastError: ExecutionRuntimeStatus['lastError'];
  private runtime: ExecutionRuntime | undefined;
  private readonly slots = new Map<number, { lease?: ExecutionRuntimeLease; state: 'reserved' | 'active' | 'stopped' | 'unknown' }>();
  constructor(private readonly bundleRoot: string, private readonly storageRoot: string) {}

  getStatus(): ExecutionRuntimeStatus {
    return { state: this.state, version: VERSION, activeTasks: [...this.slots.values()].filter(slot => slot.state !== 'stopped').length,
      ...(this.lastError ? { lastError: { ...this.lastError } } : {}) };
  }

  prepare(): Promise<ExecutionRuntime> {
    if (this.state === 'blocked') return Promise.reject(new ExecutionRuntimeError('execution_runtime_blocked'));
    if (this.operation) return this.operation;
    // A leased task owns this generation; never validate/rebuild beneath it.
    if ([...this.slots.values()].some(slot => slot.state === 'active') && this.runtime) return Promise.resolve({ ...this.runtime });
    return this.start(false);
  }

  acquire(): Promise<ExecutionRuntimeLease> { return this.reserve(); }

  acquireChild(parent: ExecutionRuntimeLease): Promise<ExecutionRuntimeLease> {
    const root = this.slots.get(0);
    if (!root || root.state !== 'active' || root.lease !== parent) {
      return Promise.reject(new ExecutionRuntimeError('execution_scope_closed'));
    }
    return this.reserve(parent);
  }

  private async reserve(parent?: ExecutionRuntimeLease): Promise<ExecutionRuntimeLease> {
    if (this.state === 'blocked') throw new ExecutionRuntimeError('execution_runtime_blocked');
    if (this.state === 'repairing' || (!parent && this.slots.size)) throw new ExecutionRuntimeError('execution_runtime_busy');
    // One parent and two isolated children; reserve capacity before any await.
    const id = parent ? [1, 2].find(slot => !this.slots.has(slot)) : 0;
    if (id === undefined || this.slots.has(id)) throw new ExecutionRuntimeError('execution_runtime_busy');
    const slot: { lease?: ExecutionRuntimeLease; state: 'reserved' | 'active' | 'stopped' | 'unknown' } = { state: 'reserved' };
    this.slots.set(id, slot);
    try {
      const runtime = await this.prepare();
      // Another slot may become unknown while preparation yields.
      if (this.getStatus().state === 'blocked') throw new ExecutionRuntimeError('execution_runtime_blocked');
      if (parent && (this.slots.get(0)?.state !== 'active' || this.slots.get(0)?.lease !== parent)) throw new ExecutionRuntimeError('execution_scope_closed');
      let released = false;
      const lease: ExecutionRuntimeLease = { runtime: { ...runtime, slotId: `slot-${id}` }, release: (stop = 'stopped') => {
        if (released) return;
        released = true;
        if (stop === 'unknown') {
          slot.state = 'unknown';
          this.state = 'blocked';
          this.lastError = { code: 'execution_runtime_blocked', message: messages.execution_runtime_blocked! };
        } else {
          slot.state = 'stopped';
          if (id !== 0) this.slots.delete(id);
          if (this.slots.size === 1 && this.slots.get(0)?.state === 'stopped') this.slots.clear();
        }
      } };
      slot.lease = lease; slot.state = 'active';
      return lease;
    } catch (error) {
      this.slots.delete(id);
      if (this.slots.size === 1 && this.slots.get(0)?.state === 'stopped') this.slots.clear();
      throw error;
    }
  }

  repair(): Promise<ExecutionRuntime> {
    if (this.state === 'blocked') return Promise.reject(new ExecutionRuntimeError('execution_runtime_blocked'));
    if (this.slots.size) return Promise.reject(new ExecutionRuntimeError('execution_runtime_busy'));
    if (this.operation) return this.state === 'repairing' ? this.operation : Promise.reject(new ExecutionRuntimeError('execution_runtime_busy'));
    return this.start(true);
  }

  private start(repair: boolean): Promise<ExecutionRuntime> {
    this.state = repair ? 'repairing' : 'preparing';
    this.lastError = undefined;
    this.operation = this.activate(repair).then(runtime => {
      this.runtime = runtime;
      this.state = 'ready';
      return { ...runtime };
    }).catch(error => {
      const failure = error instanceof ExecutionRuntimeError ? error : new ExecutionRuntimeError((error as NodeJS.ErrnoException)?.code === 'ENOSPC' ? 'execution_space_insufficient' : 'execution_prepare_failed');
      this.state = 'failed';
      this.lastError = { code: failure.code, message: failure.message };
      console.warn('[execution-runtime]', { operation: repair ? 'repair' : 'prepare', version: VERSION, code: failure.code,
        cause: diagnostic(error instanceof Error ? error.message : error) });
      throw failure;
    }).finally(() => { this.operation = undefined; });
    return this.operation;
  }

  private async activate(repair: boolean): Promise<ExecutionRuntime> {
    if (platform() !== 'darwin' || arch() !== 'arm64' || Number(release().split('.')[0]) < 25) throw new ExecutionRuntimeError('execution_platform_unsupported');
    const runtime = { executable: join(this.bundleRoot, 'DeepfieldExecutionProbe'), runtimeRoot: join(this.storageRoot, VERSION),
      kernel: join(this.bundleRoot, 'vmlinux'), supervisor: join(this.bundleRoot, 'guest-supervisor.py') };
    for (const path of [runtime.executable, runtime.kernel, runtime.supervisor]) {
      try { if (!(await lstat(path)).isFile()) throw new Error('not a regular file'); }
      catch (error) { console.warn('[execution-runtime]', { operation: 'component-check', cause: diagnostic(error) }); throw new ExecutionRuntimeError('execution_component_missing'); }
    }
    try { await access(runtime.executable, constants.X_OK); }
    catch { throw new ExecutionRuntimeError('execution_component_missing'); }
    await mkdir(this.storageRoot, { recursive: true, mode: 0o700 });
    let exists = false;
    try { await lstat(runtime.runtimeRoot); exists = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (exists && !repair) {
      try { await this.runHelper(runtime, true); return runtime; }
      catch (error) {
        // Only a failed health check triggers rebuilding. Spawn/time/output faults
        // must not erase an existing environment on an uncertain diagnosis.
        if (!(error instanceof ExecutionRuntimeError) || error.code !== 'execution_runtime_corrupt') throw error;
      }
    }
    // Only the native helper may replace runtime files: its cross-process lock
    // also protects a still-live backend left behind by a previous app process.
    await this.runHelper(runtime, false, repair || exists);
    await this.runHelper(runtime, true);
    return runtime;
  }

  private runHelper(runtime: ExecutionRuntime, validate: boolean, repair = false): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(runtime.executable, ['prepare', '--component-bundle', join(this.bundleRoot, 'components'), '--runtime-root', runtime.runtimeRoot,
        '--kernel', runtime.kernel, '--supervisor', runtime.supervisor,
        ...(validate ? ['--validate-only'] : repair ? ['--repair'] : [])], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
      let bytes = 0, stdout = '', stderr = '', failure: string | undefined, spawnError: Error | undefined;
      const timer = setTimeout(() => { failure ??= 'execution_prepare_timed_out'; child.kill('SIGKILL'); }, 120_000);
      function drain(chunk: Buffer, stream: 'stdout' | 'stderr') {
        bytes += chunk.length;
        if (stream === 'stdout') stdout = (stdout + chunk.toString('utf8')).slice(0, 64 * 1024);
        else stderr = (stderr + chunk.toString('utf8')).slice(-16 * 1024);
        if (bytes > 1024 * 1024 && !failure) { failure = 'execution_prepare_output_limit'; child.kill('SIGKILL'); }
      }
      child.stdout.on('data', chunk => drain(chunk, 'stdout'));
      child.stderr.on('data', chunk => drain(chunk, 'stderr'));
      child.on('error', error => { spawnError = error; });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        let ready = false;
        try { ready = JSON.parse(stdout).ready === true; } catch { /* Invalid output is a failed protocol, never readiness. */ }
        if (!failure && !spawnError && code === 0 && ready) { resolve(); return; }
        const errorCode = failure ?? (/execution_runtime_busy/.test(stderr) ? 'execution_runtime_busy' : spawnError || /kernel digest mismatch|invalid supervisor encoding/i.test(stderr) ? 'execution_component_missing' : /execution_space_insufficient|ENOSPC|no space left on device|NSPOSIXErrorDomain Code=28/i.test(stderr)
          ? 'execution_space_insufficient' : validate ? 'execution_runtime_corrupt' : 'execution_prepare_failed');
        console.warn('[execution-runtime]', { operation: validate ? 'validate' : 'import', version: VERSION, code: errorCode, exitCode: code, signal,
          stderr: diagnostic(stderr), ...(spawnError ? { cause: diagnostic(spawnError.message) } : {}) });
        reject(new ExecutionRuntimeError(errorCode));
      });
    });
  }
}
