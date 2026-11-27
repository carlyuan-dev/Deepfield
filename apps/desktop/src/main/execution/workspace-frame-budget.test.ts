import { describe, expect, it } from 'vitest';
import { WorkspaceFrameBudget } from './workspace-frame-budget.js';

describe('workspace content and ordinary output budgets', () => {
  it('allows repeated checkpoints exceeding the old session cap without enlarging command output', () => {
    const budget = new WorkspaceFrameBudget(100);
    for (let transfer = 0; transfer < 4; transfer++) {
      for (let part = 0; part < 80; part++) budget.accept({ kind: 'workspaceChunk', transferId: String(transfer) }, 256 * 1024);
      budget.accept({ kind: 'workspaceEnd', transferId: String(transfer) }, 100);
    }
    budget.accept({ kind: 'operation' }, 100);
    expect(() => budget.accept({ kind: 'operation' }, 1)).toThrow('execution_output_limit');
    expect(() => budget.accept({ kind: 'workspaceChunk', transferId: '0' }, 100)).toThrow('workspace_transfer_limit');
  });
  it('rejects interleaved transfers and oversized content frames', () => {
    const budget = new WorkspaceFrameBudget();
    budget.accept({ kind: 'workspaceBegin', transferId: 'one' }, 100);
    expect(() => budget.accept({ kind: 'workspaceChunk', transferId: 'two' }, 100)).toThrow('workspace_transfer_limit');
    expect(() => budget.accept({ kind: 'workspaceChunk', transferId: 'one' }, 1024 * 1024 + 1)).toThrow('workspace_frame_limit');
  });
});
