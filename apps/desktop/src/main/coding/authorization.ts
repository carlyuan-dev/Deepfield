import { randomUUID } from 'node:crypto';
import type { InteractionOwner, CodingWorkspace, OperationRef } from '@deepfield/contracts';
import type { ChatInteractionCoordinator, OperationAdapter } from '@deepfield/application';

interface Pending { owner: InteractionOwner; workspaceId: string; name: string; version: string }
/** Grants originate only from the shared HITL coordinator's trusted response path. */
export class CodingAuthorization {
  private pending = new Map<string, Pending>();
  private granted = new Map<string, Pending>();
  private receipts = new Set<string>();
  readonly adapter: OperationAdapter;
  constructor(private readonly current: (conversationId: string) => CodingWorkspace | null) {
    const resolve = (ref: OperationRef) => {
      const value = this.pending.get(ref.operationId);
      if (!value || ref.contractVersion !== '1' || this.current(value.owner.conversationId)?.workspaceId !== value.workspaceId) throw new Error('coding_authorization_expired');
      return value;
    };
    this.adapter = {
      read: async ref => {
        const value = resolve(ref);
        return { version: value.version, summary: `在「${value.name}」的隔离副本中编辑和测试代码。`, confirmationText: '原目录保持不变，完成后查看变更再决定是否应用。' };
      },
      execute: async (ref, _revision, receiptId, expectedVersion) => {
        const value = resolve(ref);
        if (value.version !== expectedVersion) throw new Error('coding_authorization_expired');
        this.granted.set(value.owner.conversationId, value); this.receipts.add(receiptId);
        return { status: 'succeeded', summary: '已允许本次在隔离副本中编辑和测试代码；原目录尚未修改。' };
      },
      reconcile: async id => this.receipts.has(id) ? { status: 'succeeded', summary: '本次执行范围已确认。' } : 'unknown',
      release: async ref => { const value = this.pending.get(ref.operationId); if (value) this.revoke(value.owner.conversationId); this.pending.delete(ref.operationId); },
    };
  }
  async request(coordinator: ChatInteractionCoordinator, owner: InteractionOwner, workspace: CodingWorkspace, assertCurrent: () => void) {
    const id = randomUUID();
    this.pending.set(id, { owner: { ...owner }, workspaceId: workspace.workspaceId, name: workspace.name, version: randomUUID() });
    try {
      const interaction = await coordinator.create(owner, { kind: 'approval', summary: '', operation: { provider: 'coding.scope', operationId: id, contractVersion: '1' } }, assertCurrent);
      if (interaction.payload.kind !== 'approval' || interaction.payload.operation.operationId !== id) this.pending.delete(id);
      return { status: 'waiting', interactionId: interaction.id };
    } catch (error) { this.pending.delete(id); throw error; }
  }
  take(conversationId: string, workspaceId: string): boolean {
    const value = this.granted.get(conversationId); this.granted.delete(conversationId);
    if (!value || value.workspaceId !== workspaceId) return false;
    return true;
  }
  clearUnusedGrant(conversationId: string) { this.granted.delete(conversationId); }
  revoke(conversationId: string) {
    this.granted.delete(conversationId);
    for (const [key, value] of this.pending) if (value.owner.conversationId === conversationId) this.pending.delete(key);
  }
}
