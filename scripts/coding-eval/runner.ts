import { usesOfficialOpenAIResponses } from '@deepfield/base/model/runtime';
import { createEvaluationMeter, type EvaluationMeasurement } from './measurement.js';
/** Single-task evaluation composition. All Agent, prompt, budget and file-tool
 * behavior belongs to production; only the trusted execution backend differs. */
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { SqliteToolAudit } from '@deepfield/application';
import { createRepositories, createUsageRepository, migrate, openDatabase } from '@deepfield/persistence';
import type { AgentWorkerEvent, ConversationId, LlmRuntimeSnapshot } from '@deepfield/contracts';
import type { UsageAttempt, UsageDeliveryHealth, UsageHealth } from '@deepfield/base/usage';
import { createApplicationRuntime, type ApplicationRuntime } from '../../apps/desktop/src/main/application-runtime.js';
import { AgentWorkerClient } from '../../apps/desktop/src/main/agent-worker-client.js';
import { CodingWorkspaceHost } from '../../apps/desktop/src/main/coding/workspace-host.js';
import { bindCodingRequest } from '../../apps/desktop/src/main/coding/request-binding.js';
import { codingTurnLifecycle } from '../../apps/desktop/src/main/coding/turn-lifecycle.js';
import { openCodingExecution } from '../../apps/desktop/src/main/coding/execution-task.js';
import type { CodingChangeSet } from '../../apps/desktop/src/main/coding/change-set.js';
import type { InteractiveTerminal } from '../../apps/desktop/src/main/execution/interactive-session.js';
import { createToolWorkerHost } from '../../apps/desktop/src/main/tool-worker-host.js';
import { createMainUsageRuntime } from '../../apps/desktop/src/main/usage-runtime.js';
import { createUtilityAssembly } from '../../apps/desktop/src/worker/assembly.js';
import { defaultPiRuntime } from '../../apps/desktop/src/worker/agent/pi-default-runtime.js';
import { HostClient } from '../../apps/desktop/src/worker/host-client.js';
import { createWorkerUsageRuntime } from '../../apps/desktop/src/worker/usage-runtime.js';
import { configureUsageRecorder } from '../../apps/desktop/src/shared/usage-collection.js';
import { configureTraceCollector, createTraceCollector } from '@deepfield/base/trace/runtime';
import type { TraceHealth } from '@deepfield/base/trace';
import { openTraceStore, type TraceStoreHealth, type TraceTimeline } from '../../apps/desktop/src/main/trace-store.js';
import { PiModelGateway } from '../../apps/desktop/src/shared/model-gateway.js';
import { createEvaluationResourceGroup, type EvaluationResourceReport } from './docker-resource-group.js';
import { createDockerCodingFactory } from './docker-session.js';
import type { PublicResourceGrant } from '../../apps/desktop/src/main/coding/public-source-resource.js';

export interface CodingEvaluationInput {
  /** Trusted, already resolved profile. Never persisted with its credentials. */
  profile: LlmRuntimeSnapshot;
  /** Unmodified benchmark issue. The runner supplies the common repair request. */
  problem: string;
  sourceDirectory: string;
  /** Host-reviewed public source bytes, never model-supplied declarations. */
  publicResourceGrants?: readonly PublicResourceGrant[];
  preparedImage: string;
  runtimeEnvironment?: Readonly<Record<string, string>>;
  dockerHost: string;
  /** Every invocation creates a fresh private userData child here. */
  outputRoot?: string;
  signal?: AbortSignal;
  /** Trusted transport injection for offline integration; Pi and Model remain real. */
  modelFetch?: typeof fetch;
  /** Same production collaboration policy; auto allows but never forces delegation. */
  delegation?: 'disabled' | 'auto';
  /** Required for the current three-way performance comparison. */
  sharedResources?: boolean;
}
export interface CodingEvaluationResult {
  status: 'completed' | 'failed' | 'cancelled' | 'infrastructure_failed';
  requestId: string;
  conversationId: string;
  userData: string;
  databasePath: string;
  events: AgentWorkerEvent[];
  /** Durable records only. Missing records do not imply zero actual requests. */
  usage: UsageAttempt[];
  usageComplete: boolean;
  measurement?: EvaluationMeasurement;
  delegation?: 'disabled' | 'auto';
  trace?: { databasePath: string; rootTraceId?: string; complete: boolean;
    collectorHealth: TraceHealth; storageHealth: TraceStoreHealth; coverage?: TraceTimeline['coverage'] };
  resources?: EvaluationResourceReport;
  finalUsageHealth: { worker: UsageDeliveryHealth; main: UsageHealth };
  failure?: { code: 'usage_incomplete' };
  terminal?: InteractiveTerminal;
  candidate?: { changeSet: CodingChangeSet; artifact: NonNullable<InteractiveTerminal['artifact']> };
}

function endpoint(port: MessagePort) {
  return {
    postMessage: (value: unknown) => port.postMessage(value),
    onMessage(listener: (value: unknown) => void) { port.on('message', listener); return () => { port.off('message', listener); }; },
    onExit(_listener: (code: number) => void) { return () => {}; },
  };
}

// The production Usage recorder is process-local. A batch scheduler must use
// separate processes, rather than racing recorder ownership across tasks.
let running = false;
export async function runCodingEvaluation(input: CodingEvaluationInput): Promise<CodingEvaluationResult> {
  if (running) throw new Error('coding_eval_process_busy');
  input.signal?.throwIfAborted();
  if (!input.problem.trim()) throw new Error('coding_eval_problem_required');
  if (input.delegation !== undefined && input.delegation !== 'disabled' && input.delegation !== 'auto') throw new Error('coding_eval_delegation_invalid');
  running = true;
  const meter = createEvaluationMeter(), measuredFetch = meter.wrap(input.modelFetch ?? fetch);
  const cleanups: Array<() => void | Promise<void>> = [];
  try {
    const outputRoot = input.outputRoot ?? tmpdir();
    await mkdir(outputRoot, { recursive: true, mode: 0o700 });
    const userData = await mkdtemp(join(outputRoot, 'deepfield-coding-eval-'));
    const databasePath = join(userData, 'deepfield.sqlite');
    const db = openDatabase(databasePath);
    cleanups.push(() => db.close());
    migrate(db);
    const resources = input.sharedResources ? await createEvaluationResourceGroup({dockerHost:input.dockerHost,image:input.preparedImage}) : undefined;
    if (resources) cleanups.push(async () => { await resources.close(); });
    // This runner composes host and worker in one process, so both emit into the
    // same production collector/store. Full Trace content capture stays off.
    const tracePath = join(userData, 'trace.sqlite');
    const traceStore = openTraceStore(tracePath);
    const traceCollector = createTraceCollector(event => traceStore.record(event));
    configureTraceCollector(traceCollector);
    cleanups.push(async () => { await traceCollector.close(); configureTraceCollector(undefined); traceStore.close(); });
    const repositories = createRepositories(db);
    const usageRepository = createUsageRepository(db);
    const mainUsage = createMainUsageRuntime(usageRepository);
    const workspace = new CodingWorkspaceHost(join(userData, 'coding'), [userData], id => repositories.conversations.getById(id as ConversationId) !== undefined, input.publicResourceGrants);
    const { port1, port2 } = new MessageChannel();
    cleanups.push(() => { port1.close(); port2.close(); });
    const mainEndpoint = endpoint(port1), workerEndpoint = endpoint(port2);
    const hostClient = new HostClient({ postMessage: value => workerEndpoint.postMessage(value) });
    const workerUsage = createWorkerUsageRuntime(hostClient);
    configureUsageRecorder(workerUsage.recorder);
    cleanups.push(() => { configureUsageRecorder(undefined); hostClient.dispose(); });
    let application!: ApplicationRuntime;
    const host = createToolWorkerHost({
      audit: new SqliteToolAudit(repositories.toolExecutions), secrets: { get: () => undefined },
      conversationRepositories: repositories, coding: workspace, usage: mainUsage.worker,
      collaboration: { save: (requestId, state) => application.chatService.saveCollaboration(requestId, state) },
      postMessage: value => mainEndpoint.postMessage(value),
    });
    const client = new AgentWorkerClient(mainEndpoint, { hostHandler: value => host.handleRequest(value) });
    cleanups.push(() => { client.dispose(); host.dispose(); });
    // One transport counts ordinary, child and Compact completion calls alike.
    const gateway = new PiModelGateway(undefined, measuredFetch);
    const piRuntime = defaultPiRuntime(gateway);
    const assembly = createUtilityAssembly({ endpoint: workerEndpoint, hostClient, agentMode: 'pi', allowDelegation: input.delegation === 'auto',
      piRuntime, modelGateway: gateway,
    });
    cleanups.push(() => assembly.loop.dispose());
    const requestId = randomUUID();
    let execution: Awaited<ReturnType<typeof openCodingExecution>> | undefined;
    let consumed!: () => void;
    const consumption = new Promise<void>(resolve => { consumed = resolve; });
    let cancellationRequested = false, executionSettled = false;
    const cancel = () => {
      if (executionSettled) return;
      cancellationRequested = true; workspace.cancel(requestId); client.cancel(requestId);
    };
    // Reverse cleanup order keeps RPC and SQLite alive until execution and
    // Usage have settled. Every closer still runs if another one fails.
    cleanups.push(() => mainUsage.shutdown());
    cleanups.push(() => workerUsage.flush());
    cleanups.push(() => workspace.dispose());
    cleanups.push(() => input.signal?.removeEventListener('abort', cancel));
    application = createApplicationRuntime({ repositories,
      profiles: { resolveActiveLlm: async () => structuredClone(input.profile), resolveActiveSearch: async () => { throw new Error('coding_eval_search_disabled'); } },
      onRequestFinished: () => consumed(),
      worker: {
        cancel: id => { workspace.cancel(id); client.cancel(id); },
        send: request => (async function* () {
          let lifecycleOwnsCleanup = false;
          try {
            input.signal?.throwIfAborted();
            const coding = await workspace.begin(request.requestId, request.context.conversationId, async (snapshot, signal) => {
              // Benchmark input must remain complete. Only Git metadata and
              // separately preinstalled dependency environments may be omitted.
              if (snapshot.omitted.some(item => item.path !== '.git' && item.reason !== 'dependency_environment')) throw new Error('coding_eval_incomplete_source');
              execution = await openCodingExecution({ snapshot, signal,
                factory: createDockerCodingFactory({ image: input.preparedImage, dockerHost: input.dockerHost, ...(input.runtimeEnvironment ? { runtimeEnvironment: input.runtimeEnvironment } : {}), ...(resources ? {resourceGroup:resources} : {}) }),
                runtime: { executable: '/unused', runtimeRoot: '/unused', kernel: '/unused', supervisor: '/unused', storage: join(userData, 'executions') },
              });
              meter.ready();
              return execution;
            }, usesOfficialOpenAIResponses(request.llm) ? { structuredValidation: true } : undefined);
            input.signal?.throwIfAborted();
            lifecycleOwnsCleanup = true;
            yield* codingTurnLifecycle(() => client.send(bindCodingRequest(request, coding)), async successful => {
              if (!successful || input.signal?.aborted) workspace.cancel(request.requestId);
              const published = await workspace.end(request.requestId);
              executionSettled = true;
              return published;
            }, coding?.editable === true ? request.requestId : undefined);
          } finally {
            if (!lifecycleOwnsCleanup) { workspace.cancel(request.requestId); await workspace.end(request.requestId); }
          }
        })(),
      },
    });
    cleanups.push(() => application.chatService.dispose());
    await workspace.initialize();
    const conversation = application.conversationService.create();
    await workspace.choose(conversation.id, async () => input.sourceDirectory);
    input.signal?.addEventListener('abort', cancel, { once: true });
    input.signal?.throwIfAborted();
    const events: AgentWorkerEvent[] = [];
    const task = `请在当前隔离工作副本中修复以下仓库问题，并运行相关测试验证修改。完成后说明修改和验证结果，无需写回原目录。\n\n仓库问题原文：\n${input.problem}`;
    await application.chatService.send(conversation.id, task, requestId, event => { events.push(event); }, { webSearch: false });
    await consumption;
    input.signal?.removeEventListener('abort', cancel);
    await workerUsage.flush();
    const finalUsageHealth = { worker: workerUsage.recorder.health(),
      main: (await mainUsage.query.getDashboard({ serviceKind: 'llm', range: 'today', timeZone: 'UTC' })).health };
    let usage: UsageAttempt[] = [], usageReadable = true;
    try { usage = usageRepository.readRange({ serviceKind: 'llm', from: '1970-01-01T00:00:00.000Z', to: '9999-12-31T23:59:59.999Z', timeZone: 'UTC' }); }
    catch { usageReadable = false; }
    const healthy = (value: UsageDeliveryHealth) => !value.currentFailure && value.lastErrorCode === null &&
      value.pendingRecords === 0 && value.recoverableRecords === 0 && value.failedRecords === 0 && value.droppedRecords === 0;
    const resourceFinal = await resources?.close();
    const measurement = meter.finish(usage);
    await traceCollector.close();
    const rootTrace = traceStore.find({ kind: 'request', id: requestId });
    const timeline = rootTrace ? traceStore.query(rootTrace.rootTraceId) : undefined;
    const traceHealth = traceCollector.health(), storageHealth = traceStore.health();
    const traceComplete = !!timeline && traceHealth.failed === 0 && traceHealth.dropped === 0 && storageHealth.failed === 0 && storageHealth.dropped === 0 &&
      timeline.usageAttemptIds.length === usage.length && usage.every(row => timeline.usageAttemptIds.includes(row.attemptId)) && timeline.coverage.status === 'observed';
    const usageComplete = measurement.requestsReconciled && usageReadable && healthy(finalUsageHealth.worker) && healthy(finalUsageHealth.main) && !finalUsageHealth.main.degraded &&
      usage.every(record => record.outcome !== 'running' && record.attemptCountStatus === 'complete');
    const last = events.at(-1);
    const view = workspace.result(conversation.id);
    const frozen = execution?.terminal?.status === 'completed' && execution.terminal.stop === 'stopped' && execution.terminal.artifact;
    const status = !usageComplete ? 'infrastructure_failed' : cancellationRequested ? 'cancelled' : last?.type === 'completed' && view && frozen ? 'completed' : 'failed';
    const result: CodingEvaluationResult = { status, requestId, conversationId: conversation.id, userData, databasePath, events,
      usage, usageComplete, measurement, delegation: input.delegation ?? 'disabled', trace: { databasePath: tracePath, ...(rootTrace ? { rootTraceId: rootTrace.rootTraceId } : {}), complete: traceComplete,
        collectorHealth: traceHealth, storageHealth, ...(timeline ? { coverage: timeline.coverage } : {}) }, finalUsageHealth, ...(!usageComplete ? { failure: { code: 'usage_incomplete' as const } } : {}),
      ...(execution?.terminal ? { terminal: execution.terminal } : {}),
      ...(resources && resourceFinal ? {resources:{version:1,limits:resources.limits,final:resourceFinal}} : {}),
    };
    if (status === 'completed' && view && execution?.terminal?.status === 'completed' && execution.terminal.stop === 'stopped' && execution.terminal.artifact) {
      const owner = workspace.candidate(conversation.id, view.taskId);
      result.candidate = { changeSet: owner.changeSet, artifact: execution.terminal.artifact };
    }
    // Credentials are deliberately absent; events and receipts retain failure context.
    await writeFile(join(userData, 'result.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
    return result;
  } finally {
    const errors: unknown[] = [];
    for (const close of cleanups.reverse()) { try { await close(); } catch (error) { errors.push(error); } }
    running = false;
    if (errors.length) throw new AggregateError(errors, 'coding_eval_cleanup_failed');
  }
}
