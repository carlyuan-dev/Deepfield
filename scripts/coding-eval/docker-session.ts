import { receiveWorkspaceDelivery, validateWorkspaceDelivery } from '../../apps/desktop/src/main/execution/workspace-delivery.js';
import { evaluationRuntimeEnvironment } from './runtime-environment.js';
/** Benchmark-only transport. No import from product code into this directory. */
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, mkdtemp, chmod, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ExecutionRejectedError } from '@deepfield/base/execution';
import type { CodingExecutionFactory } from '../../apps/desktop/src/main/coding/execution-task.js';
import { executionNotStartedError, validateExecutionSearch, validateExecutionSearchResult, type InteractiveSession, type InteractiveSessionOptions, type InteractiveTerminal } from '../../apps/desktop/src/main/execution/interactive-session.js';
import { freezeGuestExport, type CommandResult } from '../../apps/desktop/src/main/execution/guest-export.js';
import { receiveArtifact } from '../../apps/desktop/src/main/execution/receive-artifact.js';
import { WORKSPACE_POLICY_VERSION, EXECUTION_MAX_BYTES, EXECUTION_MAX_ENTRIES, EXECUTION_MAX_FILE, EXECUTION_MAX_FILES } from '../../apps/desktop/src/main/execution/limits.js';

import { dockerController } from './docker-controller-source.js';
import { openDockerChannel } from './docker-channel.js';
import { WorkspaceContentStore, type WorkspaceReference } from '../../apps/desktop/src/main/execution/workspace-content-store.js';
import { sendWorkspace, receiveWorkspace, createWorkspaceManifest, checkpointWorkspaceSource, type WorkspaceChannel } from '../../apps/desktop/src/main/execution/workspace-transfer.js';
import { workspaceDigest, workspaceReference, readWorkspaceEntry, validateWorkspaceCheckpoint, type WorkspaceCheckpoint, type WorkspaceIntegration } from '../../apps/desktop/src/main/execution/workspace-checkpoint.js';
import { pageOptions, validateReadPage, validateListPage, validateSearchPage } from '../../apps/desktop/src/main/execution/workspace-paging.js';
import { writeWorkspaceMetadata } from '../../apps/desktop/src/main/execution/workspace-metadata.js';
import { WorkspaceFrameBudget } from '../../apps/desktop/src/main/execution/workspace-frame-budget.js';
import type { EvaluationResourceGroup } from './docker-resource-group.js';

const limits = { files: EXECUTION_MAX_FILES, bytes: EXECUTION_MAX_BYTES, entries: EXECUTION_MAX_ENTRIES, fileBytes: EXECUTION_MAX_FILE };
/** Shared by every benchmark Agent using this backend; persisted with receipts. */
export const DOCKER_CODING_ENVIRONMENT = Object.freeze({
  version: 3, workspacePolicy: WORKSPACE_POLICY_VERSION,
  workspaceTmpfsBytes: 2 * 1024 ** 3, executionMemoryBytes: 1024 ** 3,
  containerMemoryBytes: 3.5 * 1024 ** 3, gitTmpfsBytes: 512 * 1024 ** 2,
});
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export interface DockerCodingOptions {
  /** Trusted prepared image, with a complete base checkout and sanitized .git. */
  image: string;
  dockerHost: string;
  docker?: string;
  python?: string;
  resourceGroup?: EvaluationResourceGroup;
  runtimeEnvironment?: Readonly<Record<string, string>>;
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

export function createDockerCodingFactory(configuration: DockerCodingOptions): CodingExecutionFactory {
  const runtimeEnvironment = evaluationRuntimeEnvironment(configuration.runtimeEnvironment);
  const docker = configuration.docker ?? 'docker';
  const call = (args: string[], input = '', milliseconds?: number) => command(docker, args, input, configuration.dockerHost, milliseconds);
  type Admission = { imageId: string; code: string; assets: string; environmentId: string };
  const groups = new Map<string, { admission: Promise<Admission>; slots: Set<number>; blocked: boolean; closed: boolean }>();
  const admit = async (): Promise<Admission> => {
    const code = await dockerController();
    const assets = await readFile(new URL('./runtime-assets.py', import.meta.url), 'utf8');
    const image = JSON.parse((await call(['image', 'inspect', configuration.image])).toString('utf8')) as { Id: string; Config: { Volumes?: Record<string, unknown> } }[];
    if (image.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(image[0]!.Id) || Object.keys(image[0]!.Config.Volumes ?? {}).length) throw Error('docker_image_configuration_invalid');
    const imageId = image[0]!.Id;
    const environmentId = createHash('sha256').update(JSON.stringify({ backend: 'docker', imageId, controller: digest(Buffer.from(code)),
      python: configuration.python ?? '/usr/bin/python3', assets: digest(Buffer.from(assets)), policy: DOCKER_CODING_ENVIRONMENT, runtimeEnvironment,
      resources: configuration.resourceGroup ? { parent: configuration.resourceGroup.parent, limits: configuration.resourceGroup.limits } : null })).digest('hex');
    return { imageId, code, assets, environmentId };
  };
  return {
    supportsWorkspaceStreaming: true,
    async childRuntime(groupRoot) {
      const group = groups.get(groupRoot);
      if (!group || group.closed) throw new ExecutionRejectedError('execution_scope_closed');
      if (group.blocked) throw Error('execution_reconcile_required');
      const slot = [1, 2].find(index => !group.slots.has(index));
      if (slot === undefined) throw new ExecutionRejectedError('execution_runtime_busy');
      group.slots.add(slot); let released = false;
      return { runtime: { executable: '/unused', runtimeRoot: '/unused', kernel: '/unused', supervisor: '/unused' }, release(stop = 'unknown') {
        if (released) return; released = true;
        if (stop === 'stopped') group.slots.delete(slot); else group.blocked = true;
      } };
    },
    async prepare(request, signal) {
      signal.throwIfAborted();
      if (request.pythonDependencies || request.nodeDependencies) throw executionNotStartedError(new Error('docker_dependencies_must_be_preinstalled'));
      if (request.workspaceSource) {
        try {
          const manifest = createWorkspaceManifest(request.workspaceSource.manifest.entries, request.workspaceSource.manifest.revision);
          if (request.workspaceSource.manifest.version !== 2 || request.workspaceSource.manifest.digest !== manifest.digest ||
            request.workspaceSource.manifest.entries.some((row, index) => row.path !== manifest.entries[index]?.path)) throw new Error('workspace_manifest_changed');
          if (request.workspaceSource.manifest.entries.some(row => row.path.split('/').includes('.git'))) throw new Error('execution_import_invalid');
          return request;
        } catch (error) { throw executionNotStartedError(error); }
      }
      // Production receiver validates portable paths, full tree quotas and bytes
      // before any container/volume is created. No dependency downloads here.
      const { tmpdir } = await import('node:os');
      const storage = await mkdtemp(join(tmpdir(), 'coding-docker-preflight-'));
      try {
        const bytes = request.files.map(file => Buffer.from(file.contentBase64, 'base64'));
        if (request.files.some((file, index) => bytes[index]!.toString('base64') !== file.contentBase64 || file.path.split('/').includes('.git'))) throw new Error('execution_import_invalid');
        await receiveArtifact({ storage, signal, limits: { files: 1000, bytes: 8 * 1024 * 1024, entries: 8192, fileBytes: 1024 * 1024 },
          manifest: request.files.map((file, index) => ({ path: file.path, type: 'file', bytes: bytes[index]!.length, sha256: digest(bytes[index]!) })),
          read: async function* (index) { yield bytes[index]!; },
        });
        return request;
      } catch (error) { throw executionNotStartedError(error); }
      finally { await rm(storage, { recursive: true, force: true }); }
    },
    async start(options: InteractiveSessionOptions): Promise<InteractiveSession> {
      options.signal?.throwIfAborted();
      // Docker may auto-create a missing parent without limits. Verify our
      // live lease before preparing any member, including a child workspace.
      if (configuration.resourceGroup) await configuration.resourceGroup.read();
      const deadline = options.deadlineMs ?? 20 * 60_000;
      if (!Number.isInteger(deadline) || deadline < 1 || deadline > 20 * 60_000) throw executionNotStartedError(new Error('execution_invalid_deadline'));
      if (!options.request.workspaceSource) throw executionNotStartedError(new Error('docker_workspace_stream_required'));
      const source = options.request.workspaceSource;
      const runId = randomUUID(), generation = randomUUID();
      const identity = { runId, generation };
      const contentStore = options.contentStore ?? new WorkspaceContentStore(options.workspaceGroupRoot ?? options.storage);
      await contentStore.initialize();
      const baseline = { revision: source.manifest.revision, digest: workspaceDigest(source.manifest.entries), entries: source.manifest.entries };
      const authorization = contentStore.createAuthorization(identity, baseline);
      let sessionReference: WorkspaceReference | undefined;
      const lifetime = new AbortController(), exporting = new AbortController();
      const mutate = <T>(work: () => Promise<T>) => contentStore.budget.mutate(work);
      const workspace = `deepfield-eval-${runId}`, git = `${workspace}-git`;
      const keeper = `${workspace}-keeper`, worker = `${workspace}-worker`;
      await mkdir(options.storage, { recursive: true, mode: 0o700 });
      const storagePath = await mutate(() => mkdtemp(join(options.storage, 'execution-')));
      const groupRoot = options.workspaceGroupRoot ?? options.storage;
      let runtimeGroup = groups.get(groupRoot);
      if (!runtimeGroup) {
        if (groupRoot !== options.storage) throw executionNotStartedError(new Error('execution_scope_closed'));
        runtimeGroup = { admission: admit(), slots: new Set(), blocked: false, closed: false }; groups.set(groupRoot, runtimeGroup);
      }
      if (runtimeGroup.closed || runtimeGroup.blocked) throw executionNotStartedError(new Error('execution_scope_closed'));
      const { code, imageId, assets, environmentId } = await runtimeGroup.admission.catch(error => { groups.delete(groupRoot); throw executionNotStartedError(error); });
      const python = configuration.python ?? '/usr/bin/python3';
      let accepting = true, cancelled = false, failed = false, terminal: Promise<InteractiveTerminal> | undefined;
      let queue: Promise<unknown> = Promise.resolve();
      let closing: Promise<InteractiveTerminal> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let deadlineAt = 0;
      let executions = 0, operations = 0, revision = 0, startingWorker = false;
      let workerId = '', keeperId = '';
      let stopEvidence: unknown;
      const observed = new Map<string, string>(), commands: CommandResult[] = [];
      const wireBudget = new WorkspaceFrameBudget();
      const control = (container: string, signal = lifetime.signal, milliseconds?: number) => openDockerChannel(docker,
        ['exec', '-i', '--user', '0:0', container === worker ? workerId : keeperId, python, '-I', '-S', '-c', code], configuration.dockerHost, signal, milliseconds, wireBudget);
      const group = options.workspaceGroupRoot ?? options.storage;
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
        await writeWorkspaceMetadata(group, join(storagePath, 'receipt.json'), { ...value, backend: 'docker', backendEnvironment: DOCKER_CODING_ENVIRONMENT, runtimeEnvironment,
          ...(configuration.resourceGroup ? {resourceGroup:{parent:configuration.resourceGroup.parent,limits:configuration.resourceGroup.limits}} : {}),
          worker, keeper, workerId, keeperId, workspace, git, imageId, stopEvidence });
        return value;
      }
      function finish(status: 'completed' | 'cancelled' | 'failed', error?: Error): Promise<InteractiveTerminal> {
        if (terminal) return terminal;
        accepting = false; lifetime.abort(error ?? new Error('execution_session_closed'));
        terminal = (async () => {
          const stop = await stopped();
          let artifact: InteractiveTerminal['artifact'];
          let pendingReference: WorkspaceReference | undefined;
          let receiving: Awaited<ReturnType<typeof receiveArtifact>> | undefined;
          let reason = error?.message;
          const discardArtifact = async () => {
            const path = artifact?.storagePath ?? receiving?.storagePath;
            if (path) await mutate(async () => { await chmod(path, 0o700); await rm(path, { recursive: true, force: true }); });
            artifact = undefined; receiving = undefined;
            if (pendingReference) { await contentStore.release(pendingReference, true); pendingReference = undefined; }
          };
          if (status === 'completed' && stop === 'stopped' && !cancelled && !failed) {
            try {
              const operationId = randomUUID(), sequence = ++operations;
              const exportMs = Math.ceil(deadlineAt - performance.now());
              if (exportMs <= 0) throw new Error('execution_deadline');
              const connection = control(keeper, exporting.signal, exportMs);
              let tree: WorkspaceCheckpoint;
              let delivery: import('../../apps/desktop/src/main/execution/workspace-delivery.js').WorkspaceDeliveryReceipt;
              try {
                await connection.channel.send({ version: 2, ...identity, operationId, sequence, action: 'export' });
                if ((await connection.channel.next()).kind !== 'quiescent') throw new Error('execution_quiescence_missing');
                const receipt = await receiveWorkspaceDelivery(connection.channel, { ...identity, operationId }, exporting.signal);
                tree = await receiveWorkspace(connection.channel, identity, exporting.signal, contentStore,
                  { kind: 'transfer', id: operationId, generation }, operationId, authorization);
                pendingReference = tree[workspaceReference] as WorkspaceReference;
                delivery = validateWorkspaceDelivery(receipt, baseline, tree, { ...identity, operationId, revision });
                if ((await connection.channel.next()).kind !== 'exportEnd') throw new Error('execution_export_incomplete');
                await connection.complete();
              } finally { connection.destroy(); }
              const files = tree.entries.filter(row => row.kind === 'file');
              const received = receiving = await receiveArtifact({ storage: storagePath, manifest: files.map(row => ({ ...row, type: 'file' })),
                limits, read: index => readWorkspaceEntry(files[index]!), signal: exporting.signal, budget: contentStore.budget });
              const reference = tree[workspaceReference]! as WorkspaceReference;
              const candidate = await contentStore.grant(reference, { kind: 'candidate', id: operationId, generation });
              tree = await contentStore.load(candidate); await contentStore.release(reference, true);
              pendingReference = candidate;
              artifact = await freezeGuestExport({ ...received, ...identity, commands, workspace: tree, contentReference: candidate, delivery },
                async () => ({ ...identity, state: stop }), contentStore.budget);
              if (cancelled || options.signal?.aborted) {
                await discardArtifact(); status = 'cancelled';
              }
            } catch (cause) { await discardArtifact(); status = 'failed'; reason = cause instanceof Error ? cause.message : 'execution_export_failed'; }
          } else if (status === 'completed') { status = cancelled ? 'cancelled' : 'failed'; reason = stop === 'unknown' ? 'execution_stop_unconfirmed' : 'execution_failed'; }
          // Unknown workers and their IDs remain available for reconciliation.
          if (stop === 'stopped') {
            try { await cleanup(); }
            catch (cause) { reason = `execution_cleanup_failed:${cause instanceof Error ? cause.message : 'unknown'}`; }
          }
          const discardOnInterruption = async () => {
            if (!cancelled && !options.signal?.aborted && !failed) return false;
            await discardArtifact();
            status = cancelled || options.signal?.aborted ? 'cancelled' : 'failed';
            reason ??= status === 'cancelled' ? 'execution_cancelled' : 'execution_deadline';
            return true;
          };
          await discardOnInterruption();
          const result = () => ({ runId, generation, storagePath, status, stop, ...(artifact ? { artifact } : {}), ...(reason ? { error: reason.slice(0, 1500) } : {}) });
          let value = await persist(result());
          if (await discardOnInterruption()) value = await persist(result());
          if (stop === 'stopped' && sessionReference) { await contentStore.release(sessionReference, true); sessionReference = undefined; }
          if (timer) clearTimeout(timer);
          options.signal?.removeEventListener('abort', abort);
          if (options.storage === groupRoot) runtimeGroup!.closed = true;
          return value;
        })();
        return terminal;
      }
      const abort = () => { cancelled = true; exporting.abort(new Error('execution_cancelled')); void finish('cancelled', new Error('execution_cancelled')); };
      sessionReference = await contentStore.hold(baseline, { kind: 'session', id: runId, generation });
      // The image's editable installs bind to /testbed. Preserve that default
      // for CLI/plugin discovery while retaining the existing same-copy alias.
      const workspacePaths = { workingDirectory: '/testbed', sameCopyPaths: ['/workspace', '/testbed'] };
      try {
        for (const volume of [workspace, git]) await call(['volume', 'create', '--driver', 'local', '--opt', 'type=tmpfs', '--opt', 'device=tmpfs', '--opt', `o=size=${volume === workspace ? DOCKER_CODING_ENVIRONMENT.workspaceTmpfsBytes : DOCKER_CODING_ENVIRONMENT.gitTmpfsBytes},uid=0,gid=0,mode=0755`, volume]);
        const create = (name: string, memory: string, workload: boolean) => call(['create', '--pull', 'never', '--init', '--name', name, ...(configuration.resourceGroup ? ['--cgroup-parent', configuration.resourceGroup.parent] : []), '--network', 'none', '--read-only', '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL', ...['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'KILL', 'SETUID', 'SETGID'].flatMap(cap => ['--cap-add', cap]), '--pids-limit', String(configuration.resourceGroup?.limits.pids ?? 96), '--memory', memory, '--memory-swap', memory, '--cpus', String(configuration.resourceGroup ? configuration.resourceGroup.limits.cpuQuotaMicros / 100000 : 2), '--user', '0:0', '--tmpfs', '/tmp:rw,nosuid,nodev,size=16m', '--mount', `type=volume,src=${workspace},dst=/volume,volume-nocopy`, ...(workload ? [...workspacePaths.sameCopyPaths.flatMap(path => ['--mount', `type=volume,src=${workspace},dst=${path},volume-subpath=work,volume-nocopy`]), ...workspacePaths.sameCopyPaths.flatMap(path => ['--mount', `type=volume,src=${git},dst=${path}/.git,readonly,volume-nocopy`])] : ['--mount', `type=volume,src=${git},dst=/baseline-git,volume-nocopy`]), '--workdir', workload ? workspacePaths.workingDirectory : '/testbed', '--entrypoint', '/bin/sleep', imageId, 'infinity']);
        const memory = String(configuration.resourceGroup?.limits.memoryBytes ?? DOCKER_CODING_ENVIRONMENT.containerMemoryBytes);
        keeperId = (await create(keeper, memory, false)).toString('utf8').trim(); await call(['start', keeperId]);
        const preparing = control(keeper, options.signal ?? lifetime.signal);
        try {
          await preparing.channel.send({ version: 2, ...identity, mode: 'interactive', workspaceTransfer: true, workspacePolicy: WORKSPACE_POLICY_VERSION, action: 'prepare', verifyImageBaseline: !options.workspaceGroupRoot || options.storage === options.workspaceGroupRoot });
          const ready = await preparing.channel.next();
          if (ready.kind !== 'workspaceReady' || ready.protocol !== 2) throw new Error('workspace_protocol_version');
          await sendWorkspace(source, preparing.channel, identity, options.signal ?? lifetime.signal);
          const prepared = await preparing.channel.next();
          if (prepared.kind !== 'prepared' || prepared.runId !== runId || prepared.generation !== generation || prepared.protocol !== 2) throw new Error('workspace_protocol_version');
          await preparing.complete();
        } finally { preparing.destroy(); }
        options.signal?.throwIfAborted();
        workerId = (await create(worker, memory, true)).toString('utf8').trim(); startingWorker = true; await call(['start', workerId]);
        await call(['exec', '-i', workerId, configuration.python ?? '/usr/bin/python3', '-I', '-S', '-c', assets]);
        options.signal?.addEventListener('abort', abort, { once: true });
        deadlineAt = performance.now() + deadline;
        timer = setTimeout(() => {
          failed = true;
          exporting.abort(new Error('execution_deadline'));
          void finish('failed', new Error('execution_deadline'));
        }, deadline);
        if (options.signal?.aborted) { abort(); throw new Error('execution_cancelled'); }
      } catch (error) {
        if (options.storage === groupRoot) runtimeGroup.closed = true;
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
        if (sessionReference) { await contentStore.release(sessionReference, true); sessionReference = undefined; }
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
      async function operation<T>(request: Record<string, unknown>, milliseconds?: number,
        exchange?: (channel: WorkspaceChannel, operationId: string) => Promise<Record<string, unknown> | undefined>): Promise<T> {
        if (operations >= 119) throw new ExecutionRejectedError('execution_operation_budget_exhausted');
        const sequence = ++operations, operationId = randomUUID();
        const connection = control(worker, lifetime.signal, milliseconds);
        try {
          await connection.channel.send({ version: 2, ...identity, ...request, operationId, sequence });
          const early = exchange ? await exchange(connection.channel, operationId) : undefined;
          const reply = early ?? await connection.channel.next();
          await connection.complete();
          if (reply.kind !== 'operation' || reply.version !== 1 || reply.runId !== runId || reply.generation !== generation || reply.operationId !== operationId || reply.sequence !== sequence || typeof reply.ok !== 'boolean') throw new Error('execution_invalid_reply');
          if (!reply.ok) {
            const allowed = new Set(['invalid_path', 'file_limit', 'workspace_limit', 'unsafe_workspace_entry', 'version_conflict', 'invalid_content', 'binary_file', 'directory_not_found', 'file_not_found', 'invalid_cursor', 'invalid_search', 'dependency_manifest_changed', 'workspace_guest_space', 'file_operation_failed']);
            if (typeof reply.error !== 'string' || !allowed.has(reply.error)) throw new Error('execution_invalid_reply');
            throw new ExecutionRejectedError(`execution_${reply.error}`);
          }
          return reply.result as T;
        } finally { connection.destroy(); }
      }
      const pageValues = (value: { cursor?: string; offset?: number; limit?: number }) => ({ ...(value.cursor !== undefined ? { cursor: value.cursor } : {}), ...(value.offset !== undefined ? { offset: value.offset } : {}), ...(value.limit !== undefined ? { limit: value.limit } : {}) });
      return {
        runId, generation, environmentId, workspacePaths,
        checkpoint() { return enqueue(async () => {
          let received: WorkspaceCheckpoint | undefined;
          const result = await operation<{ revision: number; digest: string }>({ action: 'checkpoint' }, undefined, async (channel, operationId) => {
            let first: Record<string, unknown> | undefined = await channel.next();
            if (first.kind === 'operation') return first;
            const incoming = { send: channel.send, next: async () => { const buffered = first; first = undefined; return buffered ?? channel.next(); } };
            received = await receiveWorkspace(incoming, identity, lifetime.signal, contentStore, { kind: 'checkpoint', id: operationId, generation }, operationId, authorization);
            await writeWorkspaceMetadata(group, join(storagePath, `checkpoint-${operationId}.json`), { ...identity, ...received, reference: received[workspaceReference] });
            return undefined;
          });
          if (!received || result.revision !== revision || result.revision !== received.revision || result.digest !== received.digest ||
            Object.keys(result).some(key => key !== 'revision' && key !== 'digest')) throw new Error('execution_checkpoint_revision');
          return received;
        }); },
        integrate(expected, desired) {
          const snapshot = validateWorkspaceCheckpoint(desired);
          if (!Number.isSafeInteger(expected.revision) || expected.revision < 0 || !/^[a-f0-9]{64}$/u.test(expected.digest)) return Promise.reject(new ExecutionRejectedError('execution_checkpoint_invalid'));
          return enqueue(async () => {
            observed.clear();
            const result = await operation<WorkspaceIntegration>({ action: 'integrate', expectedRevision: expected.revision, expectedDigest: expected.digest }, undefined, async (channel, operationId) => {
              const ready = await channel.next(); if (ready.kind === 'operation') return ready;
              if (ready.kind !== 'workspaceReady' || ready.protocol !== 2 || ready.operationId !== operationId) throw new Error('execution_integration_transfer');
              await sendWorkspace(checkpointWorkspaceSource(snapshot), channel, identity, lifetime.signal, { operationId, reuse: true }); return undefined;
            });
            if (result.outcome === 'committed' && result.revision === expected.revision + 1 && result.digest === snapshot.digest && result.error === undefined) contentStore.grantBaseline(authorization, snapshot);
            else if (result.outcome !== 'rolled_back' || result.revision !== expected.revision || result.digest !== expected.digest || result.error !== 'integration_failed') throw new Error('execution_integration_unconfirmed');
            revision = result.revision; return result;
          });
        },
        readPage(path, options = {}) { return enqueue(async () => { pageOptions(options); const value = validateReadPage(await operation({ action: 'read_page', path, ...pageValues(options) }), path, options); if (value.kind === 'text') observed.set(path, value.version); return value; }); },
        listPage(path, options = {}) { return enqueue(async () => { pageOptions(options, 200, false); return validateListPage(await operation({ action: 'list_page', path, ...pageValues(options) }), path, options); }); },
        searchPage(path, query, options = {}) { return enqueue(async () => { pageOptions(options, 200, false); return validateSearchPage(await operation({ action: 'search_page', path, query, ...pageValues(options) }), path, query, options); }); },
        read(path) { return enqueue(async () => { const value = await operation<{ text: string; version: string }>({ action: 'read', path }); observed.set(path, value.version); return value; }); },
        list(path) { return enqueue(() => operation({ action: 'list', path })); },
        search(path, query, offset = 0, limit = 100) { return enqueue(async () => {
          validateExecutionSearch(path, query, offset, limit);
          return validateExecutionSearchResult(await operation({ action: 'search', path, query, offset, limit }), path, offset, limit);
        }); },
        write(path, text, expectedVersion) { return enqueue(async () => {
          if (typeof text !== 'string' || Buffer.byteLength(text) > 1024 * 1024) throw new ExecutionRejectedError('execution_file_limit');
          if (expectedVersion !== null && observed.get(path) !== expectedVersion) throw new ExecutionRejectedError('execution_read_required');
          const value = await operation<{ version: string }>({ action: 'write', path, contentBase64: Buffer.from(text).toString('base64'), expectedVersion }); revision++; observed.set(path, value.version); return value;
        }); },
        exec(command, timeoutSeconds) { return enqueue(async () => {
          if (typeof command !== 'string' || !command || command.length > 16384 || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 30) throw new ExecutionRejectedError('execution_command_limit');
          if (executions >= 40) throw new ExecutionRejectedError('execution_command_budget_exhausted');
          const value = await operation<Awaited<ReturnType<InteractiveSession['exec']>>>({ action: 'exec', command, timeoutSeconds, runtimeEnvironment }, timeoutSeconds * 1000 + 10_000);
          revision++; commands.push({ index: executions++, exitCode: value.exitCode, timedOut: value.timedOut, output: value.output, truncated: value.truncated }); return value;
        }); },
        close() { if (terminal) return terminal; if (closing) return closing; closing = queue.then(() => finish('completed')); return closing; },
        cancel() { cancelled = true; exporting.abort(new Error('execution_cancelled')); return finish('cancelled', new Error('execution_cancelled')); },
      };
    },
  };
}
