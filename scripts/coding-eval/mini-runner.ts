import { createEvaluationMeter, type EvaluationMeasurement } from './measurement.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createUsageRepository, migrate, openDatabase } from '@deepfield/persistence';
import type { LlmRuntimeSnapshot } from '@deepfield/contracts';
import type { UsageAttempt, UsageHealth } from '@deepfield/base/usage';
import { createMainUsageRuntime } from '../../apps/desktop/src/main/usage-runtime.js';
import { validateMiniSubmission } from './mini-patch.js';
import { CodingWorkspaceHost } from '../../apps/desktop/src/main/coding/workspace-host.js';
import { openCodingExecution } from '../../apps/desktop/src/main/coding/execution-task.js';
import type { InteractiveTerminal } from '../../apps/desktop/src/main/execution/interactive-session.js';
import type { CodingChangeSet } from '../../apps/desktop/src/main/coding/change-set.js';
import { createDockerCodingFactory } from './docker-session.js';
import { boundedCommand } from './bounded-command.js';
import type { PreparedCodingImage } from './prepare-image.js';
import { createMiniModelTransport, MiniRpcError, redactMiniValue } from './mini-model.js';
import { createEvaluationResourceGroup, type EvaluationResourceGroup, type EvaluationResourceReport } from './docker-resource-group.js';

export const MINI_COMMIT = '04d809ceab9df28f9adaed044884180159172930';
export const MINI_LIMITS = Object.freeze({ decisions: 32, requests: 40, reservedFinalDecisions: 1, reservedFinalRequests: 1, commands: 40, tools: 120, commandSeconds: 30, workMs: 19 * 60000, totalMs: 20 * 60000, patchBytes: 65536 });
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export interface MiniEvaluationInput {
  miniRoot: string; python: string; profile: LlmRuntimeSnapshot; problem: string;
  prepared: PreparedCodingImage; dockerHost: string; outputRoot?: string;
  signal?: AbortSignal; modelFetch?: typeof fetch;
  sharedResources?: boolean;
}
export interface MiniEvaluationResult {
  kind: 'mini-swe-agent'; status: 'completed' | 'failed' | 'cancelled' | 'infrastructure_failed';
  exitReason: string; requestId: string; conversationId: string; userData: string;
  provenance: { commit: string; sourceHashes: Record<string, string>; templateHash: string; renderedPromptHash: string | null; miniVersion: string | null };
  model: Record<string, unknown>; limits: typeof MINI_LIMITS;
  decisions: number; requests: number; tools: number; commands: number;
  measurement?: EvaluationMeasurement;
  resources?: EvaluationResourceReport;
  usage: UsageAttempt[]; usageComplete: boolean; finalUsageHealth: UsageHealth;
  terminal?: InteractiveTerminal;
  submissionValidation?: { status: 'accepted' | 'rejected'; error?: string; changedPaths?: string[] };
  fullSnapshot?: { artifact: NonNullable<InteractiveTerminal['artifact']>; changeSet: CodingChangeSet };
  candidate?: { path: string; sha256: string; bytes: number; protocol: 'mini.Submitted'; applyIn: 'new-official-scoring-container' };
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new MiniRpcError('cancelled'));
    if (signal.aborted) { abort(); void promise.catch(() => {}); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Uses upstream DefaultAgent, templates, tool parser/observation formatter and
 * retry utility. No local Agent loop or selected-file patch reconstruction. */
export async function runMiniEvaluation(input: MiniEvaluationInput): Promise<MiniEvaluationResult> {
  input.signal?.throwIfAborted();
  if (!input.problem.trim()) throw new Error('mini_problem_required');
  const meter = createEvaluationMeter();
  const commit = (await boundedCommand('git', ['-C', input.miniRoot, 'rev-parse', 'HEAD'])).toString().trim();
  if (commit !== MINI_COMMIT || (await boundedCommand('git', ['-C', input.miniRoot, 'status', '--porcelain', '--untracked-files=no'])).length) throw new Error('mini_source_not_frozen');
  const files = ['src/minisweagent/agents/default.py', 'src/minisweagent/config/benchmarks/swebench.yaml', 'src/minisweagent/models/utils/actions_toolcall.py', 'src/minisweagent/models/litellm_response_model.py', 'src/minisweagent/models/utils/actions_toolcall_response.py', 'src/minisweagent/models/utils/retry.py', 'src/minisweagent/environments/docker.py'];
  const sourceHashes: Record<string, string> = {};
  for (const path of files) sourceHashes[path] = digest(await readFile(join(input.miniRoot, path)));
  await mkdir(input.outputRoot ?? tmpdir(), { recursive: true, mode: 0o700 });
  const userData = await mkdtemp(join(input.outputRoot ?? tmpdir(), 'deepfield-mini-'));
  const requestId = randomUUID(), conversationId = randomUUID(), controller = new AbortController();
  const db = openDatabase(join(userData, 'usage.sqlite')); migrate(db);
  const repository = createUsageRepository(db), usageRuntime = createMainUsageRuntime(repository);
  const workspace = new CodingWorkspaceHost(join(userData, 'coding'), [userData], id => id === conversationId, input.prepared.publicResourceGrants);
  let execution: Awaited<ReturnType<typeof openCodingExecution>> | undefined;
  let resources: EvaluationResourceGroup | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let done: any, decisions = 0, tools = 0, commands = 0, budgetReason: string | undefined, bridgeFailure: string | undefined;
  let handler: Promise<void> = Promise.resolve();
  const timers: ReturnType<typeof setTimeout>[] = [];
  const stop = (reason: string) => {
    budgetReason ??= reason; controller.abort(); workspace.cancel(requestId);
    child?.kill('SIGTERM');
  };
  const cancel = () => stop('cancelled');
  input.signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (input.sharedResources) resources = await createEvaluationResourceGroup({dockerHost:input.dockerHost,image:input.prepared.agentImageId});
    const model = createMiniModelTransport({ profile: input.profile, requestId, recorder: usageRuntime.recorder, signal: controller.signal,
      fetcher: meter.wrap(input.modelFetch ?? fetch) });
    await mkdir(join(userData, 'mini-config'), { mode: 0o700 });
    await workspace.initialize(); await workspace.choose(conversationId, async () => input.prepared.sourceDirectory);
    input.signal?.throwIfAborted();
    await workspace.begin(requestId, conversationId, async (snapshot, signal) => {
      execution = await openCodingExecution({ snapshot, signal, factory: createDockerCodingFactory({ image: input.prepared.agentImageId, dockerHost: input.dockerHost, ...(input.prepared.runtimeEnvironment ? { runtimeEnvironment: input.prepared.runtimeEnvironment } : {}), ...(resources ? {resourceGroup:resources} : {}) }),
        runtime: { executable: '/unused', runtimeRoot: '/unused', kernel: '/unused', supervisor: '/unused', storage: join(userData, 'executions') } }); return execution;
    });
    meter.ready();
    if (controller.signal.aborted) throw new MiniRpcError('cancelled');
    timers.push(setTimeout(() => stop('time_budget_exhausted'), MINI_LIMITS.workMs), setTimeout(() => stop('time_budget_exhausted'), MINI_LIMITS.totalMs));
    const bridge = fileURLToPath(new URL('./mini-bridge.py', import.meta.url)); sourceHashes['adapter/mini-bridge.py'] = digest(await readFile(bridge));
    child = spawn(input.python, ['-I', '-u', bridge], { env: { PATH: process.env.PATH, MSWEA_SILENT_STARTUP: '1', MSWEA_GLOBAL_CONFIG_DIR: join(userData, 'mini-config') }, stdio: ['pipe', 'pipe', 'pipe'] });
    const send = (value: unknown) => { if (!child?.stdin?.destroyed) child?.stdin?.write(JSON.stringify(redactMiniValue(value, input.profile.apiKey)) + '\n'); };
    const dispatch = async (request: any) => {
      if (done || request.kind !== 'rpc' || !Number.isSafeInteger(request.id)) throw new MiniRpcError('mini_rpc_invalid');
      try {
        if (controller.signal.aborted) throw new MiniRpcError(budgetReason ?? 'cancelled');
        let value: unknown;
        if (request.method === 'model') {
          const next = request.payload?.decision;
          if (!Number.isInteger(next) || next < 1 || next > 32 || (next !== decisions && next !== decisions + 1) || !Array.isArray(request.payload?.messages) || !Array.isArray(request.payload?.tools)) throw new MiniRpcError('mini_model_protocol_invalid');
          decisions = next;
          value = await abortable(model.query(request.payload.messages, request.payload.tools), controller.signal);
        } else if (request.method === 'exec') {
          if (decisions >= 32) throw new MiniRpcError('decision_budget_exhausted');
          if (model.attempts >= 40) throw new MiniRpcError('request_budget_exhausted');
          if (tools >= 120) throw new MiniRpcError('tool_budget_exhausted');
          tools++;
          const command = request.payload?.command;
          if (typeof command !== 'string' || !command || command.length + 12 > 16384) value = { output: '', returncode: -1, exception_info: 'invalid_command' };
          else {
            if (commands >= 40) throw new MiniRpcError('command_budget_exhausted');
            commands++;
            const result = await execution!.exec(`mini-command-${commands}`, `cd /testbed\n${command}`, 30);
            if (!('exitCode' in result)) throw new MiniRpcError('mini_execution_unconfirmed');
            value = { output: result.output, returncode: result.exitCode, exception_info: result.timedOut ? 'command_timeout' : '', extra: { truncated: result.truncated, timedOut: result.timedOut } };
          }
        } else throw new MiniRpcError('mini_rpc_method_invalid');
        send({ id: request.id, value });
      } catch (error) {
        const reason = controller.signal.aborted ? budgetReason ?? 'cancelled' : error instanceof MiniRpcError ? error.code : 'mini_executor_failed';
        if (reason.endsWith('budget_exhausted')) budgetReason ??= reason;
        send({ id: request.id, error: { code: reason, retryable: error instanceof MiniRpcError && error.retryable } });
      }
    };
    let pending = '', bytes = 0, stderr = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 32 * 1024 * 1024) { bridgeFailure = 'mini_bridge_output_limit'; stop(bridgeFailure); return; }
      pending += chunk.toString('utf8');
      let end: number;
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, end); pending = pending.slice(end + 1);
        handler = handler.then(async () => {
          const message = JSON.parse(line);
          if (message.kind === 'done') { if (done) throw new MiniRpcError('mini_duplicate_terminal'); done = message; }
          else await dispatch(message);
        }).catch(() => { bridgeFailure = 'mini_bridge_protocol_failed'; stop(bridgeFailure); });
      }
    });
    child.stderr!.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-8000); });
    child.stdin!.on('error', () => { if (!controller.signal.aborted && !done) { bridgeFailure = 'mini_bridge_input_failed'; stop(bridgeFailure); } });
    const exited = new Promise<number | null>((resolve, reject) => { child!.once('error', reject); child!.once('close', resolve); });
    send({ miniRoot: input.miniRoot, modelName: input.profile.modelId, modelApi: model.api, problem: input.problem });
    const code = await exited; await handler;
    if ((code !== 0 || !done || pending.trim()) && !budgetReason) bridgeFailure ??= 'mini_bridge_incomplete';
    if (stderr) await writeFile(join(userData, 'bridge.stderr.txt'), redactMiniValue(stderr, input.profile.apiKey), { mode: 0o600 });
    await usageRuntime.recorder.flush();
    const usage = repository.readRange({ serviceKind: 'llm', from: '1970-01-01T00:00:00.000Z', to: '9999-12-31T23:59:59.999Z', timeZone: 'UTC' });
    const health = (await usageRuntime.query.getDashboard({ serviceKind: 'llm', range: 'today', timeZone: 'UTC' })).health;
    const usageComplete = !health.degraded && !health.currentFailure && !health.lastErrorCode && health.pendingRecords === 0 && health.recoverableRecords === 0 && health.failedRecords === 0 && health.droppedRecords === 0 && usage.length === model.attempts && usage.every(row => row.outcome !== 'running' && row.attemptCountStatus === 'complete');
    const submission = done?.outcome?.submission;
    let eligible = !bridgeFailure && !budgetReason && !done?.failure && done?.outcome?.exit_status === 'Submitted' && decisions < 32 && model.attempts < 40 &&
      typeof submission === 'string' && submission.trim().length > 0 && !submission.includes('\0') && Buffer.byteLength(submission) <= 65536 && usageComplete;
    let submissionValidation: MiniEvaluationResult['submissionValidation'];
    if (eligible) {
      // Preserve the exact Submitted bytes independently of the full snapshot.
      const original = Buffer.from(submission);
      await writeFile(join(userData, 'submitted.patch'), original, { flag: 'wx', mode: 0o400 });
      try {
        const validated = await validateMiniSubmission(original, input.prepared, userData);
        submissionValidation = { status: 'accepted', changedPaths: validated.changedPaths };
      } catch (error) {
        eligible = false;
        submissionValidation = { status: 'rejected', error: error instanceof Error ? error.message : 'mini_patch_validation_failed' };
      }
    }
    if (!eligible) workspace.cancel(requestId);
    await workspace.end(requestId);
    const view = workspace.result(conversationId), terminal = execution?.terminal;
    const successful = eligible && terminal?.status === 'completed' && terminal.stop === 'stopped' && terminal.artifact && view;
    const resourceFinal = await resources?.close();
    const measurement = meter.finish(usage);
    const status = !usageComplete || !measurement.requestsReconciled ? 'infrastructure_failed' : bridgeFailure ? 'infrastructure_failed' : input.signal?.aborted ? 'cancelled' : successful ? 'completed' : 'failed';
    const result: MiniEvaluationResult = { kind: 'mini-swe-agent', status, exitReason: !usageComplete || !measurement.requestsReconciled ? 'usage_incomplete' : bridgeFailure ?? budgetReason ?? (submissionValidation?.status === 'rejected' ? 'mini_patch_rejected' : undefined) ?? (successful ? 'Submitted' : done?.outcome?.exit_status ?? 'mini_failed'),
      requestId, conversationId, userData, provenance: { commit: MINI_COMMIT, sourceHashes, templateHash: sourceHashes[files[1]!]!, renderedPromptHash: done?.trajectory?.messages ? digest(JSON.stringify(done.trajectory.messages.slice(0, 2))) : null, miniVersion: done?.miniVersion ?? null },
      model: { provider: input.profile.provider, modelId: input.profile.modelId, profileId: input.profile.id, configRevisionId: input.profile.configRevisionId, protocol: input.profile.protocol, api: model.api, parameters: model.parameters, temperature: 'unset', retries: 'upstream-tenacity-default', pricing: 'unpriced' },
      measurement, limits: MINI_LIMITS, decisions, requests: model.attempts, tools, commands, usage, usageComplete: usageComplete && measurement.requestsReconciled, finalUsageHealth: health, ...(submissionValidation ? { submissionValidation } : {}), ...(terminal ? { terminal } : {}) };
    if (resources && resourceFinal) result.resources = {version:1,limits:resources.limits,final:resourceFinal};
    if (status === 'completed' && successful && terminal.artifact && view) {
      result.fullSnapshot = { artifact: terminal.artifact, changeSet: workspace.candidate(conversationId, view.taskId).changeSet };
      const path = join(userData, 'model.patch');
      await writeFile(path, submission, { flag: 'wx', mode: 0o400 });
      result.candidate = { path, sha256: digest(submission), bytes: Buffer.byteLength(submission), protocol: 'mini.Submitted', applyIn: 'new-official-scoring-container' };
    }
    if (done?.trajectory) await writeFile(join(userData, 'mini.trajectory.json'), JSON.stringify(redactMiniValue(done.trajectory, input.profile.apiKey), null, 2), { mode: 0o600 });
    const redacted = redactMiniValue(result, input.profile.apiKey);
    await writeFile(join(userData, 'result.json'), JSON.stringify(redacted, null, 2), { mode: 0o600 });
    return redacted;
  } finally {
    for (const timer of timers) clearTimeout(timer);
    input.signal?.removeEventListener('abort', cancel);
    controller.abort(); child?.kill('SIGTERM');
    const cleanupErrors: unknown[] = [];
    for (const close of [() => workspace.dispose(), () => handler, () => resources?.close(), () => usageRuntime.shutdown(), () => db.close()]) {
      try { await close(); } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'mini_eval_cleanup_failed');
  }
}
