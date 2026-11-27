import { CodingChildExecutionGroup, type CodingChildCommand } from './child-execution-group.js';
import { findTrace, startTraceSpan, withTrace } from '@deepfield/base/trace/runtime';
import { pruneStoppedCodingScratch } from './storage-maintenance.js';
import { candidateView, loadCodingCandidates, saveCodingCandidate, type StoredCodingCandidate } from './candidate-store.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, resolve, join, parse } from 'node:path';
import { homedir } from 'node:os';
import type { CodingCommand, CodingContext, CodingWorkspace } from '@deepfield/contracts';
import { prepareWorkspaceSnapshot, type WorkspaceSnapshot } from './workspace-snapshot.js';
import { readFrozenChangePage } from './apply.js';
import { buildCodingChangeSet } from './change-set.js';
import { writeWorkspaceMetadata } from '../execution/workspace-metadata.js';
import type { CodingResult } from '@deepfield/contracts';
import { executionImport } from './execution-task.js';
import type { openCodingExecution } from './execution-task.js';
import { collectRepositoryValidationSnapshot } from './repository-validation.js';
import { createSnapshotReader } from './snapshot-reader.js';
import { validatePublicResourceGrants, type PublicResourceGrant } from './public-source-resource.js';

type Binding = { view: CodingWorkspace; source: string; identity: WorkspaceSnapshot['sourceIdentity'] };
type Active = { conversationId: string; controller: AbortController; reader?: ReturnType<typeof createSnapshotReader>; snapshot?: WorkspaceSnapshot; execution?: Awaited<ReturnType<typeof openCodingExecution>>; preparationFailure?: 'stopped' | 'unknown'; children?: CodingChildExecutionGroup; operations?: Set<string>; commands?: Map<string, string>; mutations?: Map<string, string> };
/** Selected folders are process-local grants. Restart requires a fresh user selection. */
export class CodingWorkspaceHost {
  private results = new Map<string, CodingResult>();
  private candidates = new Map<string, StoredCodingCandidate>();
  private bindings = new Map<string, Binding>();
  private requests = new Map<string, Active>();
  private selecting = new Set<string>();
  private closed = false;
  private deleted = new Set<string>();
  private readonly publicResourceGrants: PublicResourceGrant[];
  /** Additional public resources are approved by trusted host composition only. */
  constructor(private storage: string, private readonly forbiddenRoots: string[], private readonly exists: (id: string) => boolean, publicResourceGrants: readonly PublicResourceGrant[] = []) {
    this.publicResourceGrants = validatePublicResourceGrants(publicResourceGrants);
  }
  async initialize() {
    await mkdir(this.storage, { recursive: true, mode: 0o700 });
    this.storage=await realpath(this.storage);
    await pruneStoppedCodingScratch(this.storage);
    for(const candidate of await loadCodingCandidates(this.storage,this.exists)) {
      this.candidates.set(candidate.changeSet.taskId,candidate);
      this.results.set(candidate.conversationId,candidateView(candidate));
    }
  }
  candidate(conversationId:string, taskId:string, requireSelection=true):StoredCodingCandidate {
    this.validate(conversationId);
    const candidate=this.candidates.get(taskId);
    if(!candidate||candidate.conversationId!==conversationId)throw new Error('coding_candidate_unavailable');
    if(requireSelection) {
      const binding=this.bindings.get(conversationId);
      if(!binding||binding.source!==candidate.snapshot.sourcePath||binding.identity.device!==candidate.snapshot.sourceIdentity.device||binding.identity.inode!==candidate.snapshot.sourceIdentity.inode)throw new Error('coding_candidate_select_original');
    }
    return structuredClone(candidate);
  }
  get(id: string): CodingWorkspace | null { this.validate(id); return this.bindings.get(id)?.view ?? null; }
  async changePage(conversationId: string, taskId: string, revision: string, path: string, side: 'before' | 'after', offset: number) {
    const candidate = this.candidate(conversationId, taskId, false);
    if (candidate.changeSet.revision !== revision) throw new Error('candidate_changed');
    return readFrozenChangePage(candidate.snapshot, candidate.changeSet, path, side, offset);
  }
  result(id: string): CodingResult | null { this.validate(id); return this.results.get(id) ?? null; }
  async markApplied(conversationId:string,taskId:string,status:NonNullable<CodingResult['applyStatus']>) {
    const candidate=this.candidate(conversationId,taskId,false);candidate.applyStatus=status;
    await saveCodingCandidate(candidate);this.candidates.set(taskId,candidate);
    if(this.results.get(conversationId)?.taskId===taskId)this.results.set(conversationId,candidateView(candidate));
  }
  private validate(id: string) { if (this.closed || this.deleted.has(id) || !this.exists(id)) throw new Error('workspace_conversation_unavailable'); }
  assertIdle(id:string){this.validate(id);if(this.busy(id)||this.selecting.has(id))throw new Error('workspace_busy');}
  private busy(id: string) { return [...this.requests.values()].some(request => request.conversationId === id); }
  async choose(id: string, pick: () => Promise<string | undefined>): Promise<CodingWorkspace | null> {
    this.validate(id);
    if (this.busy(id) || this.selecting.has(id)) throw new Error('workspace_busy');
    this.selecting.add(id);
    let preview: WorkspaceSnapshot | undefined;
    try {
      const selected = await pick();
      this.validate(id);
      if (!selected) return this.get(id);
      const source = await realpath(resolve(selected));
      const home = await realpath(homedir());
      if (source === parse(source).root || source === home || source.toLowerCase() === `${home}/library`.toLowerCase() || source.toLowerCase().startsWith(`${home}/library/`.toLowerCase()) || ['/System', '/Library', '/usr', '/bin', '/sbin'].some(root => source === root || source.startsWith(root + '/'))) throw new Error('workspace_protected_source');
      if (!(await stat(source)).isDirectory()) throw new Error('workspace_not_directory');
      preview = await prepareWorkspaceSnapshot({ source, storage: this.storage, forbiddenRoots: this.forbiddenRoots, publicResourceGrants: this.publicResourceGrants });
      this.validate(id);
      const view = { workspaceId: randomUUID(), name: basename(source), files: preview.files.length, omitted: preview.omitted.length };
      this.bindings.set(id, { source, view, identity: preview.sourceIdentity });
      return view;
    } finally {
      this.selecting.delete(id);
      if (preview) await rm(preview.storagePath, { recursive: true, force: true });
    }
  }
  async begin(requestId: string, conversationId: string, openExecution?: (snapshot: WorkspaceSnapshot, signal: AbortSignal) => ReturnType<typeof openCodingExecution>, options?: { structuredValidation?: true }): Promise<CodingContext | undefined> {
    this.validate(conversationId);
    const binding = this.bindings.get(conversationId);
    if (this.selecting.has(conversationId)) throw new Error('workspace_busy');
    if (!binding) return undefined;
    if (this.busy(conversationId) || this.requests.has(requestId)) throw new Error('workspace_busy');
    const active: Active = { conversationId, controller: new AbortController() };
    this.requests.set(requestId, active);
    let executionAttempted = false;
    try {
      const snapshot = await prepareWorkspaceSnapshot({ source: binding.source, storage: this.storage, forbiddenRoots: this.forbiddenRoots, signal: active.controller.signal, publicResourceGrants: this.publicResourceGrants });
      active.snapshot = snapshot;
      if (snapshot.sourceIdentity.device !== binding.identity.device || snapshot.sourceIdentity.inode !== binding.identity.inode) throw new Error("workspace_source_changed");
      active.controller.signal.throwIfAborted();
      active.reader = createSnapshotReader(snapshot);
      if (openExecution) {
        executionAttempted = true;
        active.execution = await openExecution(snapshot, active.controller.signal);
        active.children = new CodingChildExecutionGroup(active.execution, () => this.assertActive(requestId), new Set([...snapshot.files.map(file => file.path), ...snapshot.directories]));
        active.operations = new Set(); active.commands = new Map(); active.mutations = new Map();
      }
      const repositoryValidation = active.execution ? await collectRepositoryValidationSnapshot(snapshot, active.reader, { requestId, workspaceId: binding.view.workspaceId }, active.controller.signal, options) : undefined;
      active.controller.signal.throwIfAborted();
      if (repositoryValidation) await writeWorkspaceMetadata(snapshot.storagePath, join(snapshot.storagePath, 'repository-validation.json'), repositoryValidation);
      active.controller.signal.throwIfAborted();
      return { ...(repositoryValidation ? { repositoryValidation } : {}), workspaceId: binding.view.workspaceId, generation: snapshot.id, name: binding.view.name, ...(active.execution ? { editable: true } : {}) };
    } catch (error) {
      if (active.snapshot && !active.execution && executionAttempted) {
        const receipt = (error as { receipt?: { stop?: string; started?: boolean } }).receipt;
        active.preparationFailure = receipt?.started === false || receipt?.stop === 'stopped' ? 'stopped' : 'unknown';
        try {
          await writeWorkspaceMetadata(active.snapshot.storagePath, join(active.snapshot.storagePath, 'execution-result.json'), {
            status: active.controller.signal.aborted ? 'cancelled' : 'failed', stop: active.preparationFailure,
            error: error instanceof Error ? error.message.slice(0, 500) : 'execution_start_failed',
          });
        } catch { console.warn('[coding] preparation_diagnostic_write_failed', { snapshot: active.snapshot.id }); }
      }
      this.cancel(requestId); await this.end(requestId); throw error;
    }
  }
  assertActive(requestId: string) {
    const active = this.requests.get(requestId);
    if (!active?.reader || active.controller.signal.aborted) throw new Error('workspace_scope_revoked');
  }
  async checkExecutionImport(requestId: string) {
    this.assertActive(requestId);
    const active = this.requests.get(requestId)!;
    if (!active.snapshot) throw new Error('workspace_scope_revoked');
    await executionImport(active.snapshot, active.controller.signal);
    this.assertActive(requestId);
  }
  owner(requestId: string) {
    this.assertActive(requestId);
    const active = this.requests.get(requestId)!;
    const workspace = this.bindings.get(active.conversationId)?.view;
    if (!workspace) throw new Error('workspace_scope_revoked');
    return { conversationId: active.conversationId, workspace };
  }
  async child(requestId: string, command: CodingChildCommand) {
    this.assertActive(requestId);
    const children = this.requests.get(requestId)?.children;
    if (!children) throw new Error('coding_permission_denied');
    const context = findTrace({ kind: 'task', id: command.taskId }) ?? findTrace({ kind: 'request', id: requestId });
    const span = context ? startTraceSpan('stage', requestId, { stage: `coding.child.${command.operation}`, taskId: command.taskId, runId: command.runId, receiptId: command.toolCallId }, context) : undefined;
    try {
      const result = await withTrace(span?.context, () => children.command(command));
      const state = result as { status?: string; outcome?: string };
      span?.end(state.status === 'unknown' ? 'unknown' : state.status === 'cancelled' ? 'cancelled' : state.status === 'failed' || state.outcome === 'rolled_back' ? 'failed' : 'succeeded');
      return result;
    } catch (error) { span?.end('failed', 'execution_failed'); throw error; }
  }
  async call(requestId: string, command: CodingCommand, toolCallId?: string, childRunId?: string): Promise<unknown> {
    const active = this.requests.get(requestId);
    if (!active?.reader || active.controller.signal.aborted) throw new Error('workspace_scope_revoked');
    const signal = active.controller.signal;
    const execution = active.execution;
    if (command.operation === 'exec' && command.workspace !== undefined && command.workspace !== 'working' && command.workspace !== 'baseline') throw new Error('execution_invalid_operation');
    if (execution) {
      const key = JSON.stringify([childRunId ?? 'parent', toolCallId ?? randomUUID()]);
      const fingerprint = command.operation === 'exec' ? createHash('sha256').update(JSON.stringify(['exec', command.command, command.timeoutSeconds, command.workspace ?? 'working'])).digest('hex')
        : command.operation === 'write' ? createHash('sha256').update(JSON.stringify(['write', command.path, command.text, command.expectedVersion])).digest('hex') : undefined;
      if (fingerprint && active.mutations!.has(key) && active.mutations!.get(key) !== fingerprint) throw new Error('execution_operation_conflict');
      if (!active.operations!.has(key) && active.operations!.size >= 120) throw new Error('execution_operation_budget_exhausted');
      if (command.operation === 'exec' && !active.commands!.has(key) && active.commands!.size >= 40) throw new Error('execution_command_budget_exhausted');
      active.operations!.add(key);
      if (fingerprint) active.mutations!.set(key, fingerprint);
      if (command.operation === 'exec') active.commands!.set(key, fingerprint!);
    }
    if (childRunId) {
      if (!active.children || !toolCallId) throw new Error('coding_permission_denied');
      return active.children.call(childRunId, command, toolCallId);
    }
    if (command.operation === 'write' || command.operation === 'exec') {
      if (!execution || !toolCallId) throw new Error('execution_not_authorized');
      return command.operation === 'write' ? execution.write(toolCallId, command.path, command.text, command.expectedVersion)
        : command.workspace === 'baseline' ? execution.execBaseline(toolCallId, command.command, command.timeoutSeconds)
        : execution.exec(toolCallId, command.command, command.timeoutSeconds);
    }
    if (execution) {
      if (command.operation === 'read_page') return execution.readPage(command.path, command);
      if (command.operation === 'list_page') return execution.listPage(command.path, command);
      if (command.operation === 'search_page') return execution.searchPage(command.path, command.query, command);
      if (command.operation === 'read') return execution.read(command.path);
      if (command.operation === 'list') {
        const entries = await execution.list(command.path), offset = command.offset ?? 0, limit = command.limit ?? 100;
        return { entries: entries.slice(offset, offset + limit), ...(offset + limit < entries.length ? { nextOffset: offset + limit } : {}) };
      }
      return execution.search(command.path, command.query ?? '', command.offset, command.limit);
    }
    if (command.operation === 'read_page') return active.reader.readPage(command.path, command, signal);
    if (command.operation === 'list_page') return active.reader.listPage(command.path, command, signal);
    if (command.operation === 'search_page') return active.reader.searchPage(command.path, command.query, command, signal);
    if (command.operation === 'read') return active.reader.read(command.path, signal);
    if (command.operation === 'search') return active.reader.search(command.path, command.query ?? '', command.offset, command.limit, signal);
    const entries = active.reader.list(command.path, signal), offset = command.offset ?? 0, limit = command.limit ?? 100;
    return { entries: entries.slice(offset, offset + limit), ...(offset + limit < entries.length ? { nextOffset: offset + limit } : {}) };
  }
  cancel(requestId: string) { const active = this.requests.get(requestId); active?.controller.abort(); active?.reader?.revoke(); }
  async end(requestId: string) {
    const active = this.requests.get(requestId);
    if (!active) return false;
    let published = false;
    try {
      if (active.execution) {
        try { await active.children?.close(); }
        catch (error) { active.controller.abort(); await active.execution.cancel(); throw error; }
        if (active.controller.signal.aborted) await active.execution.cancel();
        else await active.execution.close();
        const terminal = active.execution.terminal;
        if (!active.controller.signal.aborted && terminal?.status === 'completed' && terminal.stop === 'stopped' && terminal.artifact && active.snapshot) {
          const result = await buildCodingChangeSet(active.snapshot, terminal);
          await writeWorkspaceMetadata(active.snapshot.storagePath, join(active.snapshot.storagePath, 'change-set.json'), result);
          active.controller.signal.throwIfAborted();
          const candidate:StoredCodingCandidate={version:1,conversationId:active.conversationId,requestId,createdAt:new Date().toISOString(),snapshot:active.snapshot,changeSet:result};
          await saveCodingCandidate(candidate,active.controller.signal);
          active.controller.signal.throwIfAborted();
          this.candidates.set(result.taskId,candidate);
          this.results.set(active.conversationId,candidateView(candidate));
          published = true;
        }
      }
    } finally {
      this.cancel(requestId);
      this.requests.delete(requestId);
      // Execution baselines and receipts remain associated with the frozen result.
      if (active.snapshot && !active.execution && !active.preparationFailure) await rm(active.snapshot.storagePath, { recursive: true, force: true });
      else if (active.snapshot && !active.execution && active.preparationFailure === 'stopped') await rm(active.snapshot.copyPath, { recursive: true, force: true });
      else if (active.snapshot && active.execution?.terminal?.stop === 'stopped' &&
        ['failed', 'cancelled'].includes(active.execution.terminal.status)) {
        // Retain small diagnostic receipts; the failed working copy has no candidate owner.
        await rm(active.snapshot.copyPath, { recursive: true, force: true });
      }
    }
    return published;
  }
  clear(id: string): null {
    this.validate(id);
    if (this.busy(id) || this.selecting.has(id)) throw new Error('workspace_busy');
    this.bindings.delete(id); return null;
  }
  async forget(id: string) { this.deleted.add(id); this.results.delete(id); this.bindings.delete(id); await Promise.all([...this.requests].filter(([, value]) => value.conversationId === id).map(([request]) => { this.cancel(request); return this.end(request); })); }
  async dispose() { this.closed = true; this.bindings.clear(); await Promise.all([...this.requests.keys()].map(id => { this.cancel(id); return this.end(id); })); }
}
