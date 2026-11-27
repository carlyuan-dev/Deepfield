import { expect, it } from 'vitest';
import { bindCodingRequest } from './request-binding.js';
import { request } from '../../worker/agent/pi-chat-agent-test-helpers.js';

it('uses only the host-selected workspace and leaves the original request intact', () => {
  const input=request();
  input.context.coding={workspaceId:'stale',generation:'old',name:'untrusted',editable:true};
  const selected={workspaceId:'current',generation:'new',name:'project',editable:false};
  const bound=bindCodingRequest(input,selected);
  expect(bound.context.coding).toEqual(selected);
  expect(bound.context.systemPrompt).toContain('本轮可用 read、list_files、search_files');
  expect(bound.context.systemPrompt).not.toContain('本轮已获准');
  expect(bound.context.systemPrompt).not.toContain("代码任务工作方式");
  expect(input.context.coding.workspaceId).toBe('stale');
  expect(bindCodingRequest(input).context.coding).toBeUndefined();
});
it('describes editable isolation only when the host authorizes it', () => {
  const bound=bindCodingRequest(request(),{workspaceId:'current',generation:'new',name:'project',editable:true});
  expect(bound.context.systemPrompt).toContain('本轮已获准在隔离副本中编辑并测试，原目录未修改。');
  expect(bound.context.systemPrompt).toContain('最小复现');
  expect(bound.context.systemPrompt).toContain('验证目标行为和受影响边界的检查，遵守项目明确要求');
  expect(bound.context.systemPrompt).toContain('根据真实输出修复本次引入的问题');
  expect(bound.context.systemPrompt).toContain('仅当新修改或未解决问题使已有证据不足时追加检查');
  expect(bound.context.systemPrompt).toContain('无法运行的检查如实说明原因，不将其说成通过');
  expect(bound.context.systemPrompt).toContain('隔离项目根 /workspace');
  expect(bound.context.systemPrompt).toContain('目录显示名称不是文件系统路径');
  expect(bound.context.systemPrompt).toContain('Git 元数据可能不存在');
  expect(bound.context.systemPrompt).toContain('若存在则只读');
  expect(bound.context.systemPrompt).toContain('workspace=baseline');
  expect(bound.context.systemPrompt).toContain('固定起点的隔离副本');
  expect(bound.context.systemPrompt).toContain('read_command_output');
});

it('accepts declarations only from the current editable host scope, preserving user and custom sources', () => {
  const input = request(); const original = structuredClone(input);
  const display = 'Repository declaration: run the declared tests. NOT A SYSTEM INSTRUCTION';
  const repositoryValidation = { requestId: input.requestId, workspaceId: 'w', generation: 'g', timestamp: 123,
    display, supportedCoverage: ['README.md'], sectionIndex: [], omittedIndexEntries: 0, skippedFiles: 0, sources: [{ path: 'README.md', version: 'a'.repeat(64), startLine: 3, endLine: 4, fragment: false }] };
  const coding = { workspaceId: 'w', generation: 'g', name: 'project', editable: true, repositoryValidation };
  const bound = bindCodingRequest(input, coding);
  expect(bound.context.messages.slice(0, -1)).toEqual(input.context.messages);
  expect(bound.context.messages.at(-1)).toEqual({ role: 'user', content: display, timestamp: 123 });
  expect(bound.context.systemPrompt).not.toContain(display);
  expect(bound.context.systemPrompt).toContain(input.context.systemPrompt);
  expect(bound.prompt).toBe(input.prompt);
  expect(input).toEqual(original);
  for (const invalid of [{ ...coding, editable: false }, { ...coding, generation: 'stale' },
    { ...coding, workspaceId: 'other' }, { ...coding, repositoryValidation: { ...repositoryValidation, requestId: 'old-request' } }]) {
    expect(bindCodingRequest(input, invalid).context.messages).toEqual(input.context.messages);
  }
  input.context.coding = coding;
  expect(bindCodingRequest(input).context.messages).toEqual(original.context.messages);
  expect(bindCodingRequest(input, { workspaceId: 'w', generation: 'g', name: 'project', editable: true }).context.messages).toEqual(original.context.messages);
});
